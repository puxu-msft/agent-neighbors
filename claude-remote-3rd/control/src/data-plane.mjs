// data-plane.mjs — the per-session worker data plane: {api_base_url}/v1/code/sessions/{sid}/worker/...
// (report 03/04). Inbound SSE push to the worker + the worker's outbound event uplink. handleDataPlane
// returns true once it has handled (responded to) a request, false otherwise. Routes are checked in the
// original order — the SSE `/worker/events/stream` GET MUST precede the generic `/worker` GET.
import { randomUUID } from 'node:crypto'
import { session } from './state.mjs'
import { log, VERBOSE } from './log.mjs'
import { readBody, json } from './http-util.mjs'

// SSE push (inbound client_events). Frame format per report 03 §inbound SSE + report 04 §envelope.
export function pushClientEvent(sid, payload) {
  const s = session(sid)
  const seq = ++s.lastInboundSeq
  const frame = { sequence_num: seq, event_id: randomUUID(), event_type: payload.type, source: 'server', payload }
  s.inbound.push(frame)
  const wire = `id: ${seq}\nevent: client_event\ndata: ${JSON.stringify(frame)}\n\n`
  for (const res of s.subscribers) res.write(wire)
  log('out', `client_event seq=${seq} type=${payload.type} → session ${sid} (${s.subscribers.size} sub)`, frame)
  return seq
}

export function textOf(message) {
  if (!message?.content) return ''
  if (typeof message.content === 'string') return message.content
  return message.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').slice(0, 200)
}

export async function handleDataPlane(req, res, ctx) {
  const { pathname, searchParams, method: m } = ctx
  const P = (re) => re.exec(pathname)
  let mm

  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/register$/)) && m === 'POST') {
    const s = session(mm[1])
    log('in', `WORKER REGISTER session ${mm[1]} → epoch ${s.epoch}`, await readBody(req))
    json(res, 200, { worker_epoch: s.epoch, session_id: mm[1] })
    return true
  }

  // worker state restore: the worker GETs this during initialize() (race-wrapped, 404 is tolerated, but we answer cleanly)
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker$/)) && m === 'GET') {
    json(res, 200, { worker: { worker_status: session(mm[1]).status, external_metadata: null, internal_metadata: null } })
    return true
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
    return true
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
    json(res, 200, { ok: true, accepted: events.length })
    return true
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/events\/delivery$/)) && m === 'POST') {
    const body = await readBody(req)
    log('in', `DELIVERY ack session ${mm[1]}: ${(body.updates || []).map((u) => `${u.event_id?.slice?.(0, 6)}=${u.status}`).join(',')}`)
    json(res, 200, { ok: true })
    return true
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker$/)) && m === 'PUT') {
    const body = await readBody(req)
    const s = session(mm[1])
    s.status = body.worker_status || s.status
    log('in', `WORKER STATUS session ${mm[1]} → ${body.worker_status}${body.requires_action_details ? ' [requires_action: ' + body.requires_action_details.display_tool_name + ']' : ''}`, body)
    json(res, 200, { ok: true })
    return true
  }
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/worker\/heartbeat$/)) && m === 'POST') {
    await readBody(req)
    json(res, 200, { ok: true })
    return true
  }

  // remote-client input path (report 04) — also accept, for completeness
  if ((mm = P(/^\/v1\/code\/sessions\/([^/]+)\/events$/)) && m === 'POST') {
    const body = await readBody(req)
    for (const e of body.events || []) if (e.payload?.type === 'user') pushClientEvent(mm[1], { ...e.payload, session_id: mm[1] })
    json(res, 200, { ok: true })
    return true
  }

  // notification preferences (report 04 §push) — accept/echo
  if (pathname === '/api/claude_code/notification/preferences') {
    if (m === 'GET') {
      json(res, 200, { preferences: { feature_preference: {} }, push_reachability: { has_active_channel: false, platforms: [] } })
      return true
    }
    await readBody(req)
    json(res, 200, { ok: true })
    return true
  }

  return false
}
