// state.mjs — in-memory server state. SINGLETON: every handler imports these same Map references,
// so cross-handler state (sessions, work queue, SSE subscribers) is shared exactly as in the original
// single-file server. Do not re-instantiate these.
export const environments = new Map() // envId -> { id, secret, registeredAt, body }
export const sessions = new Map() // sid -> { id, epoch, lastInboundSeq, inbound:[], subscribers:Set<res>, status, outbound:[] }
export const workQueue = [] // [{ id, sessionId }]  operator-queued work, drained by /work/poll

export function session(sid) {
  if (!sessions.has(sid))
    sessions.set(sid, { id: sid, epoch: 1, lastInboundSeq: 0, inbound: [], subscribers: new Set(), status: 'unknown', outbound: [] })
  return sessions.get(sid)
}
