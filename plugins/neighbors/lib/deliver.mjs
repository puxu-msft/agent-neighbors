import { shortRef } from './store.mjs'
import { getMessageStore } from './storage/index.mjs'
import { sidForAlias } from './alias-claim.mjs'
import { withKeyLock } from './storage/mutex.mjs'
import { readHookWatermark, writeHookWatermark, readChanWatermark } from './cursor.mjs'
import { timeLabel } from './timefmt.mjs'
import { deliveryReminder, expectsReplyMark, broadcastLabel, selfRecipientLabel, deliverLine, deliveryBatchHead, deliverBatch } from './messages.mjs'

// 排序/游标一律按 MessageStore 的 _order 令牌（不透明、单调递增的到达序），不再按 msg.id。
// Redis 后端 _order=seq（服务端 INCR 单权威，跨机正确——ULID 内嵌各机墙钟会因偏移错序，seq 不会）。
// 信箱按 sid keyed（§2.1）：own-inbox 读写一律传本会话自己的 sid，不再先解析别名。
//
// wake 正交投递（channel-centric A1，§3/§7）：channel 投一切 wake:true、钩子投一切 wake:false。
//   - 广播：双水位拆两键（cursor.mjs）。钩子只收/投 wake:false 广播、推进 hook 水位（越过一切、跳过 wake:true）。
//   - 私信：maildir per-message claim 天然分轨——钩子 claim(expectWake=false) 只认 wake:false 私信，
//     channel claim(expectWake=true) 只认 wake:true 私信，按 wake 互斥、零重叠、零去重。

// 信箱 cur（已认领）的 id 集——供 new∩cur 崩溃残留对账（collectUnread 自愈 + hasUnread 不误唤醒）。
async function inboxCurIds(sid) {
  return new Set((await getMessageStore().list({ kind: 'inbox', sid, box: 'cur' })).map((m) => m && m.id).filter(Boolean))
}
// 钩子投递：收一切 wake:false（广播 + 私信），推进 hook 水位、claim(expectWake=false)。
// 广播 hook 水位单调推过一切（投 wake:false、跳过 wake:true）——hook 独立于 chan，无 stranding。
export async function collectUnread(sid, alias) {
  const hook = (await readHookWatermark(sid)).broadcast
  const bMsgs = []
  let maxB = hook
  for (const m of await getMessageStore().list({ kind: 'broadcast' })) {
    if (m._order == null) continue
    if (maxB === null || m._order > maxB) maxB = m._order // 命门：hook 水位无条件越过一切（含 wake:true），否则游标卡死
    if ((hook === null || m._order > hook) && m.from !== alias && !m.wake) bMsgs.push(m) // 只投 wake:false 广播
  }
  const iMsgs = []
  const inboxIds = []
  // 崩溃残留对账：Redis claim 是单 Lua 原子搬移、永不 new∩cur，故此支恒不入（curIds 与 new 不相交）；
  // 保留为防御性自愈（幂等：cur 已存在 → claim 只幂等清掉 orphan new、不动 cur、不影响投递），且不重复投递。
  const curIds = await inboxCurIds(sid)
  for (const m of await getMessageStore().list({ kind: 'inbox', sid, box: 'new' })) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue // m.id（字符串）仍用于 claim
    if (curIds.has(m.id)) { await getMessageStore().claim(sid, m.id, false); continue } // 残留：立即自愈清 orphan new，不投递
    if (m.wake) continue // wake:true 私信归 channel（claim expectWake=true），钩子不碰——按 wake 互斥分轨
    iMsgs.push(m); inboxIds.push(m.id)
  }
  const messages = [...bMsgs, ...iMsgs].sort((a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0))
  async function commit() {
    return withKeyLock(`commit:${sid}`, async () => {
      const persisted = (await readHookWatermark(sid)).broadcast
      const broadcast = (persisted === null || (maxB !== null && maxB > persisted)) ? maxB : persisted
      await writeHookWatermark(sid, { broadcast })
      for (const id of inboxIds) await getMessageStore().claim(sid, id, false) // 钩子只认 wake:false 私信
    })
  }
  return { messages, commit }
}

// 共享谓词：广播是否应「由 channel 投递/唤醒」= 有 _order 且 wake=true。channel pump 与 hasUnread 共用，
// 单点化避免 `m.wake` 散写漂移。注：这是「唤醒/channel 投递」资格；钩子投递走 collectUnread 的 `!m.wake`（互斥）。
export function broadcastShouldWake(m) { return !!(m && m._order != null && m.wake) }

// 纯只读：本会话是否有"值得唤醒"的未读。供 watcher 阻塞判定（idle-rewake，A2 再删）。信箱按本会话 sid 读。
// channel-centric：唤醒归 channel（投一切 wake:true）。本函数读 chan 水位 → channel 即时提交 wake:true 后
// 它对 wake:true 广播自然查无未读、对 wake:true 私信(已被 channel claim 移出 new)亦查无 → idle-rewake 变 inert。
// wake:false 不唤醒（钩子在活动时投递，不打断 idle）。
export async function hasUnread(sid, alias) {
  const chan = (await readChanWatermark(sid)).broadcast
  for (const m of await getMessageStore().list({ kind: 'broadcast' })) {
    if (!broadcastShouldWake(m)) continue // 仅 wake:true 广播才唤醒（防惊群；wake:false 由钩子活动时投递，与 pump 共用谓词）
    if ((chan === null || m._order > chan) && m.from !== alias) return true
  }
  // wake:true 私信：channel 投递+claim(true) 后移出 new；尚未被 channel 处理者仍在 new → 唤醒（兜底）。
  const news = (await getMessageStore().list({ kind: 'inbox', sid, box: 'new' }))
    .filter((m) => typeof m.id === 'string' && m.id && m.from !== alias && m.wake)
  if (!news.length) return false
  const curIds = await inboxCurIds(sid)
  return news.some((m) => !curIds.has(m.id))
}
// 纯只读：本会话信箱（new ∪ cur）是否已有 reply_to===reqId 的应答。供 reply watcher 判定（A2 子系统，暂留）。信箱按本会话 sid 读。
// 扫 cur 是必须的：交错的 commit() 会把应答从 new 移到 cur，只扫 new 会漏判。
// shortRef 粒度比较：agent 全程只见 shortRef(末6位)，回复方写入的 reply_to 即短 ref，
// 而 watcher 武装传入的 reqId 是完整 ULID——两侧归一到 shortRef 才能命中。null/空 reply_to 经守卫短路。
export async function hasReply(sid, reqId) {
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', sid, box })) { if (m && m.reply_to && shortRef(m.reply_to) === shortRef(reqId)) return true }
  }
  return false
}
// 只读：收集 `as` 已回复的消息短 ref 集——扫「候选发件人 senders 的信箱(new∪cur) + 广播」中 from===as 的 reply_to。
// 供 query 的 unanswered 过滤（与 reply-watcher 无关，§17 V5/4c：勿连带删）。信箱按 sid keyed → senders 别名经 sidForAlias 解析。
// best-effort：被 gc 回收的旧回复不在此集；别名未认领→跳过其信箱。
export async function repliedRefsBy(as, senders) {
  const ms = getMessageStore()
  const out = new Set()
  const collect = (msgs) => { for (const m of msgs) { if (m && m.from === as && m.reply_to) out.add(shortRef(m.reply_to)) } }
  for (const alias of new Set(senders)) {
    if (!alias) continue
    const sid = await sidForAlias(alias)
    if (!sid) continue
    collect(await ms.list({ kind: 'inbox', sid, box: 'new' }))
    collect(await ms.list({ kind: 'inbox', sid, box: 'cur' }))
  }
  collect(await ms.list({ kind: 'broadcast' }))
  return out
}
// 信箱(new∪cur)当前最大 _order 令牌（基线，供 reply-watcher 判"新"，A2 子系统暂留）；空则 ''（'' 作 -∞）。
// 返回值被 send-core 不透明透传作 sinceId。信箱按本会话 sid 读。
export async function maxInboxId(sid) {
  let mx = ''
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', sid, box })) { if (m && m._order != null && m._order > mx) mx = m._order }
  }
  return mx
}
// 信箱(new∪cur)是否有来自 from、且 _order>sinceId 的新消息（容错应答方未线程化 reply_to，A2 子系统暂留）。信箱按本会话 sid 读。
export async function hasFromAfter(sid, from, sinceId) {
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', sid, box })) { if (m && m.from === from && m._order != null && m._order > sinceId) return true }
  }
  return false
}
export function formatMessages(messages) {
  const now = Date.now()
  const lines = messages.map((m) => deliverLine({
    ref: shortRef(m.id), from: m.from,
    to: m.to === 'broadcast' ? broadcastLabel() : selfRecipientLabel(),
    label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '',
    mark: m.expects_reply ? expectsReplyMark() : '', body: m.body,
  }))
  return deliverBatch({ head: deliveryBatchHead(now), lines, reminder: deliveryReminder() })
}
