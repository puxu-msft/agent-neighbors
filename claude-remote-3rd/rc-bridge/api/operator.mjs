// operator.mjs — the operator / driver API (NOT part of the bridge protocol): inspect state, inject a user turn, queue work. handleOperator returns true once it has responded, false otherwise.
// State now comes from the Stage-1 engine (ctx.engine); the data plane is ccr-ingress (ADR-016), so turn injection pushes through a live ccr-ingress transport (ctx.ingress) when the server holds one, else 409.
import { randomUUID } from 'node:crypto'
import { log } from './log.mjs'
import { readBody, json } from './http-util.mjs'
import { userTurn } from '../../ccr-ingress/src/protocol.mjs'

export async function handleOperator(req, res, ctx) {
  const { pathname, method: m, engine } = ctx

  // Liveness/readiness for probes (no auth, no side effects).
  if ((pathname === '/healthz' || pathname === '/readyz') && m === 'GET') {
    const s = engine._state
    json(res, 200, { status: 'ok', environments: Object.keys(s.environments).length, sessions: Object.keys(s.sessions).length, queued: s.queue.queued.length })
    return true
  }

  if (pathname === '/_state' && m === 'GET') {
    json(res, 200, {
      environments: Object.values(engine._state.environments).map((e) => ({ id: e.id })),
      sessions: Object.values(engine._state.sessions).map((s) => ({ id: s.id, status: s.status })),
      workQueue: engine._state.queue.queued,
      // surface the last server-driven push decision so a misfire is queryable, not only in logs.
      notifications: engine._state.notifications?.lastDecision ?? null,
    })
    return true
  }
  if (pathname === '/_say' && m === 'POST') {
    const { session: sid, text } = await readBody(req)
    if (!sid || !text) {
      json(res, 400, { error: 'need {session, text}' })
      return true
    }
    // The data plane is ccr-ingress (ADR-016). Inject only when the server holds a live ingress transport;
    // the standalone api/server.mjs drives no worker (no ctx.ingress) → 409. The real inject path is the
    // joint E2E driving ccr-ingress directly.
    if (!ctx.ingress) {
      json(res, 409, { error: 'no connected worker; the data plane is ccr-ingress — inject via the joint E2E or a live ingress transport' })
      return true
    }
    ctx.ingress.push(userTurn(String(text)))
    json(res, 200, { ok: true })
    return true
  }
  if (pathname === '/_queue-work' && m === 'POST') {
    const { session: sid = `sess_${randomUUID().slice(0, 8)}` } = await readBody(req)
    const work = { id: `work_${randomUUID().slice(0, 8)}`, sessionId: sid }
    await engine.enqueueWork(work)
    log('·', `queued work ${work.id} → session ${sid}`)
    json(res, 200, { ok: true, work })
    return true
  }

  return false
}
