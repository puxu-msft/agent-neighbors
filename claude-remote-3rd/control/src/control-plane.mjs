// control-plane.mjs — the bridge control plane on api.anthropic.com (report 01 §endpoint map, report 02):
// environment register/deregister, the work-poll queue (which emits the work secret + spawn fields), and
// the /v1/sessions lifecycle. handleControlPlane returns true once it has responded, false otherwise.
import { randomUUID } from 'node:crypto'
import { session, environments, workQueue } from './state.mjs'
import { log, redactHeaders } from './log.mjs'
import { readBody, json } from './http-util.mjs'
import { workSecretFor, spawnFieldsFor } from './work.mjs'

export async function handleControlPlane(req, res, ctx) {
  const { pathname, method: m, BASE, DATAPLANE_WSS } = ctx
  const P = (re) => re.exec(pathname)
  let mm

  // register environment
  if (pathname === '/v1/environments/bridge' && m === 'POST') {
    const body = await readBody(req)
    const id = `env_${randomUUID().slice(0, 8)}`
    environments.set(id, { id, secret: `envsec_${randomUUID()}`, registeredAt: Date.now(), body })
    log('in', `REGISTER environment → ${id}  machine=${body.machine_name} dir=${body.directory} max=${body.max_sessions}`, {
      headers: redactHeaders(req.headers), body,
    })
    json(res, 200, { environment_id: id, environment_secret: environments.get(id).secret })
    return true
  }
  // deregister environment (real binary issues DELETE on teardown — report 01 endpoint map)
  if ((mm = P(/^\/v1\/environments\/bridge\/([^/]+)$/)) && m === 'DELETE') {
    environments.delete(mm[1])
    log('in', `DEREGISTER environment ${mm[1]}`)
    json(res, 200, { ok: true })
    return true
  }

  // work poll — hand out a queued work item (with a work secret pointing the data plane at us)
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/poll$/)) && m === 'GET') {
    const work = workQueue.shift()
    if (!work) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('') // empty body ⇒ CLI treats as "no work" (report 03 §poll)
      return true
    }
    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}` // ccr ingress no-ops this — any value works
    const secret = workSecretFor({ sessionIngressToken, apiBaseUrl: BASE }) // ← steer data plane back at us (report 01)
    // Seam to the orchestrator (ingress integration): the exact fields the bridge worker spawn contract needs.
    // sdkUrl carries the data-plane host the worker dials (must be an approved host under TLS for a real worker).
    const spawn = spawnFieldsFor({
      sessionId: work.sessionId,
      sdkUrl: `${DATAPLANE_WSS}/v2/session_ingress/ws/${work.sessionId}`,
      sessionIngressToken,
      epoch: session(work.sessionId).epoch,
    })
    log('in', `WORK POLL env=${mm[1]} → dispatch work ${work.id} session=${work.sessionId} sdkUrl=${spawn.sdkUrl}`)
    json(res, 200, { id: work.id, data: { type: 'session', id: work.sessionId }, secret, spawn })
    return true
  }
  if ((mm = P(/^\/v1\/environments\/([^/]+)\/work\/([^/]+)\/(ack|stop|heartbeat)$/)) && m === 'POST') {
    await readBody(req)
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
    session(id).status = 'created'
    log('in', `CREATE session → ${id}  source=${body.source} title=${body.title ?? '∅'}`, body)
    json(res, 200, { id })
    return true
  }
  if ((mm = P(/^\/v1\/sessions\/([^/]+)$/)) && m === 'GET') {
    json(res, 200, { id: mm[1], status: session(mm[1]).status })
    return true
  }
  if ((mm = P(/^\/v1\/sessions\/([^/]+)\/archive$/)) && m === 'POST') {
    session(mm[1]).status = 'archived'
    log('in', `ARCHIVE session ${mm[1]}`)
    json(res, 200, { ok: true })
    return true
  }

  return false
}
