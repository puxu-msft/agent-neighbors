import { shortRef } from './store.mjs'
import { getMessageStore } from './storage/index.mjs'
import { withKeyLock } from './storage/mutex.mjs'
import { readCursor, writeCursor } from './cursor.mjs'
import { timeLabel } from './timefmt.mjs'
import { deliveryReminder, expectsReplyMark, broadcastLabel, selfRecipientLabel, deliverLine, deliveryBatchHead, deliverBatch } from './messages.mjs'

// 排序/游标一律按 MessageStore 的 _order 令牌（不透明、单调递增的到达序），不再按 msg.id。
// FS 后端 _order===id（单机单时钟，行为零变化、旧游标零迁移）；Redis 后端 _order=seq（服务端 INCR 单权威，
// 跨机正确——ULID 内嵌各机墙钟会因偏移错序，seq 不会）。单部署内 _order 类型一致（FS 全串 / Redis 全数值），
// 故朴素 > / < 可比，无需跨类型比较器（切换消息后端需重置游标，属部署级操作，不在此处兜底）。
// 信箱 cur（已认领）的 id 集——供 new∩cur 崩溃残留对账（collectUnread 自愈 + hasUnread 不误唤醒）。
async function inboxCurIds(alias) {
  return new Set((await getMessageStore().list({ kind: 'inbox', alias, box: 'cur' })).map((m) => m && m.id).filter(Boolean))
}
export async function collectUnread(sid, alias) {
  const cur = await readCursor(sid)
  const bMsgs = []
  let maxB = cur.broadcast
  for (const m of await getMessageStore().list({ kind: 'broadcast' })) {
    if (m._order == null) continue
    if (maxB === null || m._order > maxB) maxB = m._order
    if ((cur.broadcast === null || m._order > cur.broadcast) && m.from !== alias) bMsgs.push(m)
  }
  const iMsgs = []
  const inboxIds = []
  // 崩溃残留对账：FS claim 是「先建 cur 再删 new」两步（非原子，刻意宁可重复不可丢失）；若崩在两步之间，
  // 同一 id 会同时留在 new∩cur（cur=已认领=已投递过）。这类残留**立即 claim 自愈**（幂等：cur 已存在 → claim 只
  // 幂等清掉 orphan new、不动 cur、不影响投递），且**不重复投递**。立即清而非留待 commit——否则 stranded-only 下
  // commit 因 messages.length===0 被调用点门控跳过 → 残留 new 既会自旋唤醒 hasUnread、又会在 gcInboxCur 回收 cur 后
  // 令 new 复活重投。Redis claim 是单 Lua 原子搬移、永不 new∩cur，故此支恒不入（curIds 与 new 不相交）。
  const curIds = await inboxCurIds(alias)
  for (const m of await getMessageStore().list({ kind: 'inbox', alias, box: 'new' })) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue // m.id（字符串）仍用于 claim
    if (curIds.has(m.id)) { await getMessageStore().claim(alias, m.id); continue } // 残留：立即自愈清 orphan new，不投递
    iMsgs.push(m); inboxIds.push(m.id)
  }
  const messages = [...bMsgs, ...iMsgs].sort((a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0))
  async function commit() {
    return withKeyLock(`commit:${sid}`, async () => {
      const persisted = (await readCursor(sid)).broadcast
      const broadcast = (persisted === null || (maxB !== null && maxB > persisted)) ? maxB : persisted
      await writeCursor(sid, { broadcast })
      for (const id of inboxIds) await getMessageStore().claim(alias, id)
    })
  }
  return { messages, commit }
}
// 共享谓词：广播是否应「唤醒/经 channel 推送」= 有 _order 且 wake=true（请求级，防惊群）。
// 只判 wake 资格——`from!==alias`（不唤醒自己发的广播）是按收件人 alias 的、留在各调用点（hasUnread/pump），
// 不并入本谓词。hasUnread（agent/hook fallback 唤醒）与 channel-server pump（channel 推送=唤醒）共用此谓词，
// 单点化避免 `!m.wake` 散写漂移。注：这是「唤醒」资格，非「投递」——投递由 collectUnread/钩子负责、不看 wake。
export function broadcastShouldWake(m) { return !!(m && m._order != null && m.wake) }

// 纯只读：本会话是否有"值得唤醒"的未读。供 watcher 阻塞判定。
// 定向私信(inbox/new 他人消息)始终唤醒；广播默认不唤醒（惊群），仅发送时标 wake:true 的广播才唤醒（请求级 m.wake）。
// 注：这是「唤醒」判定，非「投递」；广播投递仍由 collectUnread/channel 推送负责，不受此门影响。
export async function hasUnread(sid, alias) {
  const cur = await readCursor(sid)
  for (const m of await getMessageStore().list({ kind: 'broadcast' })) {
    if (!broadcastShouldWake(m)) continue // 广播仅 wake:true 才唤醒（请求级，防惊群；与 pump 共用谓词）
    if ((cur.broadcast === null || m._order > cur.broadcast) && m.from !== alias) return true
  }
  const news = (await getMessageStore().list({ kind: 'inbox', alias, box: 'new' }))
    .filter((m) => typeof m.id === 'string' && m.id && m.from !== alias)
  if (!news.length) return false
  // 排除 new∩cur 残留（已认领、非真未读）——与 collectUnread 投递判定对称，防 stranded-only 残留自旋唤醒。
  // 仅在确有候选 new 时才扫 cur（轮询热路径，省空信箱的开销）。Redis 下 curIds 与 new 不相交，恒不影响结果。
  const curIds = await inboxCurIds(alias)
  return news.some((m) => !curIds.has(m.id))
}
// 纯只读：本会话信箱（new ∪ cur）是否已有 reply_to===reqId 的应答。供 reply watcher 判定。
// 扫 cur 是必须的：交错的 PostToolUse commit() 会把应答从 new 移到 cur，只扫 new 会漏判。
// shortRef 粒度比较：agent 全程只见 shortRef(末6位)，回复方写入的 reply_to 即短 ref，
// 而 watcher 武装传入的 reqId 是完整 ULID——两侧归一到 shortRef 才能命中（含 broadcast 期待回应，
// 此时无 responder 兜底，全靠本函数）。null/空 reply_to 经 m.reply_to 守卫短路，不会误配。
export async function hasReply(alias, reqId) {
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', alias, box })) { if (m && m.reply_to && shortRef(m.reply_to) === shortRef(reqId)) return true }
  }
  return false
}
// 只读：收集 `as` 已回复的消息短 ref 集——扫「候选发件人 senders 的信箱(new∪cur) + 广播」中 from===as 的 reply_to。
// 供 query 的 unanswered 过滤。回复落点见 send-core.mjs：P2P 回复落原发件人信箱、广播回复落广播渠道，
// 故只需扫候选发件人信箱 + 广播，不必扫全部信箱。
// best-effort：被 gc 回收的旧回复不在此集（query spec §4.3 已记此假阳性局限）。
export async function repliedRefsBy(as, senders) {
  const ms = getMessageStore()
  const out = new Set()
  const collect = (msgs) => { for (const m of msgs) { if (m && m.from === as && m.reply_to) out.add(shortRef(m.reply_to)) } }
  for (const alias of new Set(senders)) {
    if (!alias) continue
    collect(await ms.list({ kind: 'inbox', alias, box: 'new' }))
    collect(await ms.list({ kind: 'inbox', alias, box: 'cur' }))
  }
  collect(await ms.list({ kind: 'broadcast' }))
  return out
}
// 信箱(new∪cur)当前最大 _order 令牌（基线，供 reply-watcher 判"新"）；空则 ''（'' 作 -∞：
// 任一后端下 m._order > '' 恒真——FS 串比较 / Redis 数值 > 0）。返回值被 send-core 不透明透传作 sinceId。
export async function maxInboxId(alias) {
  let mx = ''
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', alias, box })) { if (m && m._order != null && m._order > mx) mx = m._order }
  }
  return mx
}
// 信箱(new∪cur)是否有来自 from、且 _order>sinceId 的新消息（容错应答方未线程化 reply_to 的情况）。
export async function hasFromAfter(alias, from, sinceId) {
  for (const box of ['new', 'cur']) {
    for (const m of await getMessageStore().list({ kind: 'inbox', alias, box })) { if (m && m.from === from && m._order != null && m._order > sinceId) return true }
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
