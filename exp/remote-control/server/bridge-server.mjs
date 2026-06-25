// bridge-server.mjs — experimental THIRD-PARTY Claude Code "Remote Control" bridge server.
//
// A permissive, dependency-free implementation of BOTH bridge planes (see ../reports/), built to:
//   1. accept whatever a real (redirected) `claude` sends and LOG the full request/response sequence
//      — a protocol *observatory* that validates the reverse-engineering and reveals the exact
//      session orchestration we could not fully trace statically;
//   2. actively DRIVE a session — inject a `user` turn over the inbound SSE stream and print the
//      worker's outbound `assistant` / `result` events.
//
// It is NOT a faithful re-host of Anthropic's service — it is the minimum that makes a worker talk.
// Endpoints are annotated with the report section that documents them.
//
// Run:  node bridge-server.mjs            (listens on http://127.0.0.1:8787)
// Env:  PORT (default 8787), RC_VERBOSE=1 (dump bodies)

import http from 'node:http'
import { randomUUID } from 'node:crypto'

const PORT = Number(process.env.PORT || 8787)
const VERBOSE = process.env.RC_VERBOSE === '1'
const BASE = `http://127.0.0.1:${PORT}` // handed to the worker as the data-plane api_base_url

// Data-plane base the spawned worker's --sdk-url points at. For a JOINT E2E with exp/ccr, set this to
// the approved-host TLS endpoint ccr serves (e.g. wss://claude.fedstart.com:8788). Defaults to this
// server's own /v1/code/... data plane over plain ws (self-test only — a real worker needs the ccr
// TLS-bypass to reach an approved host). The orchestrator reads work.spawn.sdkUrl from /work/poll.
const DATAPLANE_WSS = process.env.RC_DATAPLANE_WSS || `ws://127.0.0.1:${PORT}`

// ───────────────────────────── in-memory state ─────────────────────────────
const environments = new Map() // envId -> { id, secret, registeredAt, body }
const sessions = new Map() // sid   -> { id, epoch, lastInboundSeq, inbound:[], subscribers:Set<res>, status, outbound:[] }
const workQueue = [] // [{ id, sessionId }]  operator-queued work, drained by /work/poll

function session(sid) {
  if (!sessions.has(sid))
    sessions.set(sid, { id: sid, epoch: 1, lastInboundSeq: 0, inbound: [], subscribers: new Set(), status: 'unknown', outbound: [] })
  return sessions.get(sid)
}

// b64url JSON helper (the "work secret" encoding — report 02 §credential ladder)
const b64urlJson = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')

// ───────────────────────────── logging ─────────────────────────────
const ts = () => new Date().toISOString().slice(11, 23)
function log(dir, msg, extra) {
  const arrow = dir === 'in' ? '←' : dir === 'out' ? '→' : '·'
  process.stdout.write(`${ts()} ${arrow} ${msg}\n`)
  if (VERBOSE && extra !== undefined) process.stdout.write('            ' + JSON.stringify(extra) + '\n')
}
const redactHeaders = (h) => {
  const o = {}
  for (const [k, v] of Object.entries(h)) o[k] = /authorization|token|secret|cookie/i.test(k) ? '<redacted>' : v
  return o
}

// ───────────────────────────── SSE push (inbound client_events) ─────────────────────────────
// Frame format per report 03 §inbound SSE + report 04 §envelope.
function pushClientEvent(sid, payload) {
  const s = session(sid)
  const seq = ++s.lastInboundSeq
  const frame = { sequence_num: seq, event_id: randomUUID(), event_type: payload.type, source: 'server', payload }
  s.inbound.push(frame)
  const wire = `id: ${seq}\nevent: client_event\ndata: ${JSON.stringify(frame)}\n\n`
  for (const res of s.subscribers) res.write(wire)
  log('out', `client_event seq=${seq} type=${payload.type} → session ${sid} (${s.subscribers.size} sub)`, frame)
  return seq
}

// ───────────────────────────── body helpers ─────────────────────────────
const readBody = (req) =>
  new Promise((resolve) => {
    let d = ''
    req.on('data', (c) => (d += c))
    req.on('end', () => {
      try {
        resolve(d ? JSON.parse(d) : {})
      } catch {
        resolve({ _raw: d })
      }
    })
  })
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

// ───────────────────────────── router ─────────────────────────────
const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, BASE)
  const m = req.method
  const P = (re) => re.exec(pathname)
  let mm // regex-match scratch, reused across route checks

  // ===== operator / driver API (not part of the bridge protocol) =====
  if (pathname === '/_state' && m === 'GET') {
    return json(res, 200, {
      environments: [...environments.values()].map((e) => ({ id: e.id })),
      sessions: [...sessions.values()].map((s) => ({
        id: s.id, status: s.status, inbound: s.inbound.length, outbound: s.outbound.length, subscribers: s.subscribers.size,
      })),
      workQueue,
    })
  }
  if (pathname === '/_say' && m === 'POST') {
    const { session: sid, text, parent_tool_use_id = null } = await readBody(req)
    if (!sid || !text) return json(res, 400, { error: 'need {session, text}' })
    const seq = pushClientEvent(sid, {
      type: 'user', session_id: sid, parent_tool_use_id, message: { role: 'user', content: String(text) },
      client_platform: 'thirdparty-cli', inbound_origin: 'human',
    })
    return json(res, 200, { ok: true, seq })
  }
  if (pathname === '/_queue-work' && m === 'POST') {
    const { session: sid = `sess_${randomUUID().slice(0, 8)}` } = await readBody(req)
    const work = { id: `work_${randomUUID().slice(0, 8)}`, sessionId: sid }
    workQueue.push(work)
    log('·', `queued work ${work.id} → session ${sid}`)
    return json(res, 200, { ok: true, work })
  }

  // ===== CONTROL PLANE (report 01 §endpoint map, report 02) =====

  // register environment
  if (pathname === '/v1/environments/bridge' && m === 'POST') {
    const body = await readBody(req)
    const id = `env_${randomUUID().slice(0, 8)}`
    environments.set(id, { id, secret: `envsec_${randomUUID()}`, registeredAt: Date.now(), body })
    log('in', `REGISTER environment → ${id}  machine=${body.machine_name} dir=${body.directory} max=${body.max_sessions}`, {
      headers: redactHeaders(req.headers), body,
    })
    return json(res, 200, { environment_id: id, environment_secret: environments.get(id).secret })
  }
  // deregister environment (real binary issues DELETE on teardown — report 01 endpoint map)
  if ((mm = P(/^\/v1\/environments\/bridge\/([^/]+)$/)) && m === 'DELETE') {
    environments.delete(mm[1])
    log('in', `DEREGISTER environment ${mm[1]}`)
    return json(res, 200, { ok: true })
  }

  // work poll  — hand out a queued work item (with a work secret pointing the data plane at us)
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/poll$/)) && m === 'GET') {
    const work = workQueue.shift()
    if (!work) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end('') // empty body ⇒ CLI treats as "no work" (report 03 §poll)
    }
    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}` // ccr ingress no-ops this — any value works
    const secret = b64urlJson({
      version: 1,
      session_ingress_token: sessionIngressToken,
      api_base_url: BASE, // ← steer the per-session data plane back to this server (report 01)
      use_code_sessions: true,
    })
    // Seam to the orchestrator (exp/ccr integration): the exact fields the bridge worker spawn contract needs.
    // sdkUrl carries the data-plane host the worker dials (must be an approved host under TLS for a real worker).
    const spawn = {
      sessionId: work.sessionId,
      sdkUrl: `${DATAPLANE_WSS}/v2/session_ingress/ws/${work.sessionId}`,
      session_ingress_token: sessionIngressToken,
      workerEpoch: session(work.sessionId).epoch,
      useCcrV2: true,
    }
    log('in', `WORK POLL env=${mm[1]} → dispatch work ${work.id} session=${work.sessionId} sdkUrl=${spawn.sdkUrl}`)
    return json(res, 200, { id: work.id, data: { type: 'session', id: work.sessionId }, secret, spawn })
  }
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/([^/]+)\/(ack|stop|heartbeat)$/)) && m === 'POST') {
    await readBody(req)
    log('in', `WORK ${mm[3].toUpperCase()} env=${mm[1]} work=${mm[2]}`)
    return json(res, 200, mm[3] === 'heartbeat' ? { lease_extended: true, state: 'active' } : { ok: true })
  }
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/bridge\/reconnect$/)) && m === 'POST') {
    log('in', `BRIDGE RECONNECT env=${mm[1]}`, await readBody(req))
    return json(res, 200, { ok: true })
  }

  // sessions
  if (pathname === '/v1/sessions' && m === 'POST') {
    const body = await readBody(req)
    const id = body.id || `sess_${randomUUID().slice(0, 8)}`
    session(id).status = 'created'
    log('in', `CREATE session → ${id}  source=${body.source} title=${body.title ?? '∅'}`, body)
    return json(res, 200, { id })
  }
  if ((mm = P(/^\/v1\/sessions\/([^/]+)$/)) && m === 'GET') return json(res, 200, { id: mm[1], status: session(mm[1]).status })
  if ((mm = P(/^\/v1\/sessions\/([^/]+)\/archive$/)) && m === 'POST') {
    session(mm[1]).status = 'archived'
    log('in', `ARCHIVE session ${mm[1]}`)
    return json(res, 200, { ok: true })
  }

  // ===== DATA PLANE — {api_base_url}/v1/code/sessions/{sid}/worker/... (report 03/04) =====

  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/register$/)) && m === 'POST') {
    const s = session(mm[1])
    log('in', `WORKER REGISTER session ${mm[1]} → epoch ${s.epoch}`, await readBody(req))
    return json(res, 200, { worker_epoch: s.epoch, session_id: mm[1] })
  }

  // worker state restore: the worker GETs this during initialize() (race-wrapped, 404 is tolerated, but we answer cleanly)
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker$/)) && m === 'GET') {
    return json(res, 200, { worker: { worker_status: session(mm[1]).status, external_metadata: null, internal_metadata: null } })
  }

  // inbound SSE stream (server → worker): replay client_events with seq > from_sequence_num
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/events\/stream$/)) && m === 'GET') {
    const sid = mm[1]
    const s = session(sid)
    const from = Number(searchParams.get('from_sequence_num') || req.headers['last-event-id'] || 0)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    res.write(': connected\n\n')
    for (const f of s.inbound) if (f.sequence_num > from) res.write(`id: ${f.sequence_num}\nevent: client_event\ndata: ${JSON.stringify(f)}\n\n`)
    s.subscribers.add(res)
    log('in', `SSE OPEN session ${sid} from_seq=${from} (replayed ${s.inbound.filter((f) => f.sequence_num > from).length})`)
    const ka = setInterval(() => res.write(': keepalive\n\n'), 15000)
    req.on('close', () => {
      clearInterval(ka)
      s.subscribers.delete(res)
      log('·', `SSE CLOSE session ${sid}`)
    })
    return
  }

  // outbound worker events (worker → server): the assistant/result/system stream — print them
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/(events|internal-events)$/)) && m === 'POST') {
    const sid = mm[1]
    const body = await readBody(req)
    const events = body.events || []
    const s = session(sid)
    for (const e of events) {
      s.outbound.push(e)
      const p = e.payload || {}
      let summary = p.type
      if (p.type === 'assistant') summary = `assistant: ${textOf(p.message)}`
      else if (p.type === 'result') summary = `result: ${p.subtype} (${p.num_turns} turns, $${p.total_cost_usd ?? '?'})`
      else if (p.type === 'stream_event') summary = `stream_event ${p.event?.type ?? ''}`
      else if (p.type === 'system') summary = `system/${p.subtype}`
      log('in', `WORKER EVENT session ${sid}: ${summary}`, VERBOSE ? p : undefined)
    }
    return json(res, 200, { ok: true, accepted: events.length })
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/events\/delivery$/)) && m === 'POST') {
    const body = await readBody(req)
    log('in', `DELIVERY ack session ${mm[1]}: ${(body.updates || []).map((u) => `${u.event_id?.slice?.(0, 6)}=${u.status}`).join(',')}`)
    return json(res, 200, { ok: true })
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker$/)) && m === 'PUT') {
    const body = await readBody(req)
    const s = session(mm[1])
    s.status = body.worker_status || s.status
    log('in', `WORKER STATUS session ${mm[1]} → ${body.worker_status}${body.requires_action_details ? ' [requires_action: ' + body.requires_action_details.display_tool_name + ']' : ''}`, body)
    return json(res, 200, { ok: true })
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/heartbeat$/)) && m === 'POST') {
    await readBody(req)
    return json(res, 200, { ok: true })
  }

  // remote-client input path (report 04) — also accept, for completeness
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/events$/)) && m === 'POST') {
    const body = await readBody(req)
    for (const e of body.events || []) if (e.payload?.type === 'user') pushClientEvent(mm[1], { ...e.payload, session_id: mm[1] })
    return json(res, 200, { ok: true })
  }

  // notification preferences (report 04 §push) — accept/echo
  if (pathname === '/api/claude_code/notification/preferences') {
    if (m === 'GET') return json(res, 200, { preferences: { feature_preference: {} }, push_reachability: { has_active_channel: false, platforms: [] } })
    await readBody(req)
    return json(res, 200, { ok: true })
  }

  // fall-through: log unknown routes so the observatory captures anything we missed
  await readBody(req)
  log('in', `UNHANDLED ${m} ${pathname}`, { headers: redactHeaders(req.headers) })
  json(res, 404, { error: 'unhandled', method: m, path: pathname })
})

function textOf(message) {
  if (!message?.content) return ''
  if (typeof message.content === 'string') return message.content
  return message.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').slice(0, 200)
}

server.listen(PORT, '127.0.0.1', () => {
  log('·', `third-party bridge server on ${BASE}`)
  log('·', `point a (patched) claude at it:  CLAUDE_BRIDGE_BASE_URL=${BASE}  (needs the bundle patch — see README)`)
  log('·', `drive it:  node drive.mjs say <sessionId> "your prompt"   |   self-test: node test-selfcheck.mjs`)
})
