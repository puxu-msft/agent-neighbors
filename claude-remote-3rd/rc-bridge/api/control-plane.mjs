// control-plane.mjs — the bridge control plane on api.anthropic.com (report 01 §endpoint map, report 02): environment register/deregister, the work-poll queue (which emits the work secret + spawn fields), and the /v1/sessions lifecycle. handleControlPlane returns true once it has responded, false otherwise.
import { randomUUID } from 'node:crypto'
import { log, logger, redactHeaders } from './log.mjs'
import { readBody, json } from './http-util.mjs'
import { workSecretFor, spawnFieldsFor } from '../engine/work.mjs'
import { decidePush, FEATURE } from './notifications.mjs'

const LEASE_MS = Number(process.env.RC_LEASE_MS || 30000)

export async function handleControlPlane(req, res, ctx) {
  const { pathname, method: m, BASE, DATAPLANE_WSS, engine } = ctx
  const P = (re) => re.exec(pathname)
  let mm
  // best-effort session-status map, now persisted per-write via the engine store (ADR-025). Reads do
  // NOT persist (no durable placeholder rows); writes ensure-mutate-putSession. ensureSession returns
  // the live cached session (so an in-place mutation stays observable via _state) or a fresh transient
  // that putSession will cache + persist.
  const ensureSession = (id) => engine.getSession(id) ?? { id, status: 'unknown' }
  // notifications: account-level preferences + the last push decision (report 04 §push). Default = all
  // off. DEFAULT_NOTIF is a FACTORY (never a shared constant) so a write can't alias/pollute the all-off
  // default; a read falls back to a fresh default without persisting it.
  const DEFAULT_NOTIF = () => ({ prefs: { feature_preference: { [FEATURE]: { enable_email: false, enable_push: false } } }, lastDecision: null })

  // register environment
  if (pathname === '/v1/environments/bridge' && m === 'POST') {
    const body = await readBody(req)
    const id = `env_${randomUUID().slice(0, 8)}`
    const env = { id, secret: `envsec_${randomUUID()}`, registeredAt: Date.now(), body }
    engine.registerEnvironment(env)
    log('in', `REGISTER environment → ${id}  machine=${body.machine_name} dir=${body.directory} max=${body.max_sessions}`, {
      headers: redactHeaders(req.headers), body,
    })
    json(res, 200, { environment_id: id, environment_secret: env.secret })
    return true
  }
  // deregister environment (real binary issues DELETE on teardown — report 01 endpoint map)
  if ((mm = P(/^\/v1\/environments\/bridge\/([^/]+)$/)) && m === 'DELETE') {
    engine.deleteEnvironment(mm[1])
    log('in', `DEREGISTER environment ${mm[1]}`)
    json(res, 200, { ok: true })
    return true
  }

  // work poll — hand out a queued work item (with a work secret pointing the data plane at us)
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/poll$/)) && m === 'GET') {
    const now = Date.now()
    await engine.reclaimWork(now)              // recover items whose worker died (lease expired) before dispatching
    const work = await engine.claimWork(LEASE_MS, now)
    if (!work) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('') // empty body ⇒ CLI treats as "no work" (report 03 §poll)
      return true
    }
    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}` // ccr ingress no-ops this — any value works
    const secret = workSecretFor({ sessionIngressToken, apiBaseUrl: BASE }) // ← steer data plane back at us (report 01)
    // Seam to the orchestrator (ccr-ingress integration): the exact fields the bridge worker spawn contract needs.
    // sdkUrl carries the data-plane host the worker dials (must be an approved host under TLS for a real worker).
    const spawn = spawnFieldsFor({
      sessionId: work.sessionId,
      sdkUrl: `${DATAPLANE_WSS}/v2/session_ingress/ws/${work.sessionId}`,
      sessionIngressToken,
      epoch: 1, // sessions start at epoch 1; ccr-ingress owns worker-epoch progression (ADR-016), engine has no session epoch
      identity: work, // forward the FULL ma-peers identity payload ma-api rode on the item (spec §4.3, gap 4 — no truncation)
    })
    log('in', `WORK POLL env=${mm[1]} → dispatch work ${work.id} session=${work.sessionId} sdkUrl=${spawn.sdkUrl}`)
    json(res, 200, { id: work.id, data: { type: 'session', id: work.sessionId }, secret, spawn })
    return true
  }
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/([^/]+)\/(ack|stop|heartbeat)$/)) && m === 'POST') {
    await readBody(req)
    if (mm[3] === 'heartbeat') await engine.heartbeatWork(mm[2], LEASE_MS, Date.now())
    else await engine.ackWork(mm[2]) // ack | stop
    log('in', `WORK ${mm[3].toUpperCase()} env=${mm[1]} work=${mm[2]}`)
    json(res, 200, mm[3] === 'heartbeat' ? { lease_extended: true, state: 'active' } : { ok: true })
    return true
  }
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/bridge\/reconnect$/)) && m === 'POST') {
    log('in', `BRIDGE RECONNECT env=${mm[1]}`, await readBody(req))
    json(res, 200, { ok: true })
    return true
  }

  // sessions
  if (pathname === '/v1/sessions' && m === 'POST') {
    const body = await readBody(req)
    const id = body.id || `sess_${randomUUID().slice(0, 8)}`
    const s = ensureSession(id); s.status = 'created'; engine.putSession(s)
    log('in', `CREATE session → ${id}  source=${body.source} title=${body.title ?? '∅'}`, body)
    json(res, 200, { id })
    return true
  }
  if ((mm = P(/^\/v1\/sessions\/([^/]+)$/)) && m === 'GET') {
    json(res, 200, { id: mm[1], status: engine.getSession(mm[1])?.status ?? 'unknown' })
    return true
  }
  if ((mm = P(/^\/v1\/sessions\/([^/]+)\/archive$/)) && m === 'POST') {
    const s = ensureSession(mm[1]); s.status = 'archived'; engine.putSession(s)
    log('in', `ARCHIVE session ${mm[1]}`)
    json(res, 200, { ok: true })
    return true
  }

  // notification preferences — the account's push/email toggles the server consults (report 04 §push)
  if (pathname === '/api/claude_code/notification/preferences' && m === 'GET') {
    json(res, 200, { preferences: (engine.getNotifications() ?? DEFAULT_NOTIF()).prefs, push_reachability: { has_active_channel: false, platforms: [] } })
    return true
  }
  if (pathname === '/api/claude_code/notification/preferences' && m === 'PUT') {
    const body = await readBody(req)
    // Accept only a well-formed bundle (must carry feature_preference); else keep the old prefs, so
    // a malformed PUT can't poison the chain decidePush reads. A rejected PUT is a true no-op — it does
    // NOT persist (no default row materialized on bad input). (report 04 also lists `bogosort`; only
    // code_requires_action is modeled here — the §push scope.)
    const n = engine.getNotifications() ?? DEFAULT_NOTIF()
    if (body?.preferences?.feature_preference) { n.prefs = body.preferences; engine.putNotifications(n) }
    else logger.warn('notif_prefs.rejected_malformed', { reason: 'no feature_preference; kept prior prefs' })
    json(res, 200, { preferences: n.prefs })
    return true
  }

  // worker status — the real worker reports requires_action + pending_action via `PUT …/worker`
  // (data plane); this `…/worker_status` route is a modeling seam so the SERVER's push decision
  // (it never pushes directly) is observable via _state. Mirror idle/running/requires_action.
  if ((mm = P(/^\/v1\/sessions\/([^/]+)\/worker_status$/)) && m === 'PUT') {
    const body = await readBody(req)
    const n = engine.getNotifications() ?? DEFAULT_NOTIF()
    const decision = decidePush(body.worker_status, n.prefs)
    if (['idle', 'running', 'requires_action', 'archived'].includes(body.worker_status)) {
      const s = ensureSession(mm[1]); s.status = body.worker_status; engine.putSession(s)
    }
    n.lastDecision = { sessionId: mm[1], pending_action: body.pending_action ?? null, ...decision }
    engine.putNotifications(n)
    log('in', `WORKER STATUS ${mm[1]} → ${body.worker_status}  push=${decision.push} email=${decision.email}`)
    json(res, 200, { ...decision, pending_action: body.pending_action ?? null })
    return true
  }

  return false
}
