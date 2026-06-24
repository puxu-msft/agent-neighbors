import { getSessionStore } from './storage/index.mjs'
import { onlineAliases } from './sessions.mjs'

// 状态记录经 SessionStore（阶段3：并入 self 主记录的 status_text/status_ts 字段，无独立 session:status 键），
// **按 sid keyed**（§2.1/§6——别名可回收复用、sid 才是稳定身份；alias 已在 self 记录里，status 不再单存）。
// setStatus 在宿主 self 不存在时 no-op（status 依附已注册会话）；list 展示时由在线会话 sid 取其状态。
// 阶段4：删 setStatus 的 alias 死参（self 已存 alias，setStatus 从不用它——阶段3 遗留清理）。
export async function setStatus(sid, text) {
  await getSessionStore().setStatus(sid, { text, ts: new Date().toISOString() })
}
export async function getStatus(sid) { return getSessionStore().getStatus(sid) }

// 联表活跃同伴与状态。Promise.all 并发取各状态（按 sid 读）；逐条自守——单个读错
// 不崩整个 list（与 find-session 的 statusFor 自守对称）。
export async function listWithStatus() {
  const online = await onlineAliases()
  return Promise.all(online.map(async (o) => {
    let s = null
    try { s = await getStatus(o.sid) } catch { /* 读错 → 该条状态留空 */ }
    return { alias: o.alias, joinedAt: o.joinedAt, text: s?.text ?? null, statusTs: s?.ts ?? null }
  }))
}
