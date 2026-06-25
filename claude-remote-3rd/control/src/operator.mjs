// operator.mjs — the operator / driver API (NOT part of the bridge protocol): inspect state, inject a
// user turn, queue work. handleOperator returns true once it has responded, false otherwise.
import { randomUUID } from 'node:crypto'
import { environments, sessions, workQueue, session } from './state.mjs'
import { pushClientEvent } from './data-plane.mjs'
import { log } from './log.mjs'
import { readBody, json } from './http-util.mjs'

export async function handleOperator(req, res, ctx) {
  const { pathname, method: m } = ctx

  if (pathname === '/_state' && m === 'GET') {
    json(res, 200, {
      environments: [...environments.values()].map((e) => ({ id: e.id })),
      sessions: [...sessions.values()].map((s) => ({
        id: s.id, status: s.status, inbound: s.inbound.length, outbound: s.outbound.length, subscribers: s.subscribers.size,
      })),
      workQueue,
    })
    return true
  }
  if (pathname === '/_say' && m === 'POST') {
    const { session: sid, text, parent_tool_use_id = null } = await readBody(req)
    if (!sid || !text) {
      json(res, 400, { error: 'need {session, text}' })
      return true
    }
    const seq = pushClientEvent(sid, {
      type: 'user', session_id: sid, parent_tool_use_id, message: { role: 'user', content: String(text) },
      client_platform: 'thirdparty-cli', inbound_origin: 'human',
    })
    json(res, 200, { ok: true, seq })
    return true
  }
  if (pathname === '/_queue-work' && m === 'POST') {
    const { session: sid = `sess_${randomUUID().slice(0, 8)}` } = await readBody(req)
    const work = { id: `work_${randomUUID().slice(0, 8)}`, sessionId: sid }
    workQueue.push(work)
    log('·', `queued work ${work.id} → session ${sid}`)
    json(res, 200, { ok: true, work })
    return true
  }

  return false
}
