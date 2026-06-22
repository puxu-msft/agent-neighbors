import { getSessionStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'

// 状态记录经 SessionStore（键 session:status:<sid>），**按 sid keyed**（§2.1/§6——别名可回收复用、sid 才是稳定身份）。
// 记录仍内嵌 alias 作展示名；list 展示时由在线会话的 sid 取其状态，sid→alias 已由 onlineAliases 给出。
export async function setStatus(sid, alias, text) {
  await getSessionStore().setStatus(sid, { alias, text, ts: new Date().toISOString() })
}
export async function getStatus(sid) { return getSessionStore().getStatus(sid) }

// 联表活跃对等会话与状态。Promise.all 并发取各状态（按 sid 读）；逐条自守——单个读错
// 不崩整个 list（与 find-session 的 statusFor 自守对称）。
export async function listWithStatus() {
  const online = await onlineAliases()
  return Promise.all(online.map(async (o) => {
    let s = null
    try { s = await getStatus(o.sid) } catch { /* 读错 → 该条状态留空 */ }
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  }))
}
