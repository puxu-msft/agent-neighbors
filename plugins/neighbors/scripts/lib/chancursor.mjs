import { getKvStore } from './storage/index.mjs'

// channel 推送游标：与投递游标（cursor.mjs）完全独立。channel-server 只读它 + 推送 + 推进自己，
// 从不调 collectUnread/commit/moveMessage——消息 commit 仍由生命周期钩子独占。
// 形如 {broadcast, inbox, broadcastBase, inboxBase}：
//   - broadcast/inbox = 已推入 <channel> 的最大 _order 令牌（防重推，泵每轮推进）。
//   - broadcastBase/inboxBase = channel server 启动时刻的 max _order 基线（init 时写一次，此后永不变）。
//     基线划分"积压 vs 推送"：_order ≤ Base 是启动前的积压（channel 从不推，钩子负责投递）；
//     Base < _order ≤ cursor 是 channel 已推送（钩子去重抑制）。令牌为 MessageStore 的 _order（FS 下 ===id）。
// 缺省（无文件/坏文件）→ 四字段全 null：Base=null 表示 channel 从未启动（channelPushed 一律 false，绝不误抑制）。
export async function readChanCursor(sid) {
  const c = await getKvStore().get({ ns: 'chan', id: sid })
  return {
    broadcast: c?.broadcast ?? null,
    inbox: c?.inbox ?? null,
    broadcastBase: c?.broadcastBase ?? null,
    inboxBase: c?.inboxBase ?? null,
  }
}
export async function writeChanCursor(sid, cur) {
  await getKvStore().put({ ns: 'chan', id: sid }, {
    broadcast: cur.broadcast ?? null,
    inbox: cur.inbox ?? null,
    broadcastBase: cur.broadcastBase ?? null,
    inboxBase: cur.inboxBase ?? null,
  })
}

// 纯只读判定：消息 m 是否已由 channel 推送（即"在推送区间内"）。env-agnostic 钩子据此做内容去重。
//   广播消息（m.to==='broadcast'）按 broadcast 字段比较；其余（私信）按 inbox 字段比较。
//   推送区间：Base < m._order ≤ cursor。区间外（_order ≤ Base 积压 / _order > cursor 尚未推）→ false，钩子照常显示。
//   令牌为 MessageStore 的 _order（FS 下 _order===id，行为零变化；Redis 下 _order=seq，跨机抗时钟偏移），与 deliver/pump 一致。
// 安全：Base 为 null（channel 从未启动）→ false（没推过任何东西，钩子全权投递，绝不误抑制丢显示）。
export async function channelPushed(sid, m) {
  if (!m || m._order == null) return false
  if (m.to === 'broadcast' && !m.wake) return false // wake=false 广播不经 channel（pump 不推它）→ 钩子全权投递，永不算"已推"（化解单值游标无法表达"稀疏跳过"的丢消息冲突）
  const c = await readChanCursor(sid)
  const isBroadcast = m.to === 'broadcast'
  const base = isBroadcast ? c.broadcastBase : c.inboxBase
  const cursor = isBroadcast ? c.broadcast : c.inbox
  if (base === null) return false // channel 从未启动：什么都没推
  return m._order > base && (cursor !== null && m._order <= cursor)
}
