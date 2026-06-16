import { shortRef } from './store.mjs'
import { getMessageStore } from './storage/index.mjs'
import { withKeyLock } from './storage/mutex.mjs'
import { readCursor, writeCursor } from './cursor.mjs'
import { timeLabel } from './timefmt.mjs'
import { DELIVERY_REMINDER, EXPECTS_REPLY_MARK, BROADCAST_LABEL, SELF_RECIPIENT_LABEL, deliverLine, deliveryBatchHead } from './messages.mjs'

// 排序/游标一律按 MessageStore 的 _order 令牌（不透明、单调递增的到达序），不再按 msg.id。
// FS 后端 _order===id（单机单时钟，行为零变化、旧游标零迁移）；Redis 后端 _order=seq（服务端 INCR 单权威，
// 跨机正确——ULID 内嵌各机墙钟会因偏移错序，seq 不会）。单部署内 _order 类型一致（FS 全串 / Redis 全数值），
// 故朴素 > / < 可比，无需跨类型比较器（切换消息后端需重置游标，属部署级操作，不在此处兜底）。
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
  for (const m of await getMessageStore().list({ kind: 'inbox', alias, box: 'new' })) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue // m.id（字符串）仍用于 claim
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
  for (const m of await getMessageStore().list({ kind: 'inbox', alias, box: 'new' })) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue
    return true
  }
  return false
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
    to: m.to === 'broadcast' ? BROADCAST_LABEL : SELF_RECIPIENT_LABEL,
    label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '',
    mark: m.expects_reply ? EXPECTS_REPLY_MARK : '', body: m.body,
  }))
  return `${deliveryBatchHead(now)}\n${lines.join('\n')}\n${DELIVERY_REMINDER}`
}
