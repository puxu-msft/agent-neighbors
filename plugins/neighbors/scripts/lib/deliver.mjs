import { broadcastDir, inboxNew, inboxCur } from './paths.mjs'
import { listMessages, moveMessage, shortRef } from './store.mjs'
import { readCursor, writeCursor } from './cursor.mjs'
import { timeLabel, nowStamp } from './timefmt.mjs'

const REMINDER = '（仅在消息确实需要你行动或回应时才处理/回复；无需处理则继续手头工作，不要为了回复而回复。）'

export function collectUnread(sid, alias) {
  const cur = readCursor(sid)
  const bMsgs = []
  let maxB = cur.broadcast
  for (const m of listMessages(broadcastDir())) {
    if (typeof m.id !== 'string' || !m.id) continue
    if (maxB === null || m.id > maxB) maxB = m.id
    if ((cur.broadcast === null || m.id > cur.broadcast) && m.from !== alias) bMsgs.push(m)
  }
  const iMsgs = []
  const inboxIds = []
  for (const m of listMessages(inboxNew(alias))) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue
    iMsgs.push(m); inboxIds.push(m.id)
  }
  const messages = [...bMsgs, ...iMsgs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  function commit() {
    const persisted = readCursor(sid).broadcast
    const broadcast = (persisted === null || (maxB !== null && maxB > persisted)) ? maxB : persisted
    writeCursor(sid, { broadcast })
    for (const id of inboxIds) moveMessage(inboxNew(alias), inboxCur(alias), id)
  }
  return { messages, commit }
}
// 纯只读：本会话是否存在未读（广播 id>游标且他人发 / inbox/new 有他人消息）。供 watcher 阻塞判定。
export function hasUnread(sid, alias) {
  const cur = readCursor(sid)
  for (const m of listMessages(broadcastDir())) {
    if (typeof m.id !== 'string' || !m.id) continue
    if ((cur.broadcast === null || m.id > cur.broadcast) && m.from !== alias) return true
  }
  for (const m of listMessages(inboxNew(alias))) {
    if (typeof m.id !== 'string' || !m.id || m.from === alias) continue
    return true
  }
  return false
}
// 纯只读：本会话信箱（new ∪ cur）是否已有 reply_to===reqId 的应答。供 reply watcher 判定。
// 扫 cur 是必须的：交错的 PostToolUse commit() 会把应答从 new 移到 cur，只扫 new 会漏判。
export function hasReply(alias, reqId) {
  // shortRef 粒度比较：agent 全程只见 shortRef(末6位)，回复方写入的 reply_to 即短 ref，
  // 而 watcher 武装传入的 reqId 是完整 ULID——两侧归一到 shortRef 才能命中（含 broadcast 期待回应，
  // 此时无 responder 兜底，全靠本函数）。null/空 reply_to 经 m.reply_to 守卫短路，不会误配。
  for (const dir of [inboxNew(alias), inboxCur(alias)]) {
    for (const m of listMessages(dir)) { if (m && m.reply_to && shortRef(m.reply_to) === shortRef(reqId)) return true }
  }
  return false
}
// 信箱(new∪cur)当前最大消息 id（基线，供 reply-watcher 判"新"）；空则 ''。
export function maxInboxId(alias) {
  let mx = ''
  for (const dir of [inboxNew(alias), inboxCur(alias)]) {
    for (const m of listMessages(dir)) { if (m && typeof m.id === 'string' && m.id > mx) mx = m.id }
  }
  return mx
}
// 信箱(new∪cur)是否有来自 from、且 id>sinceId 的新消息（容错应答方未线程化 reply_to 的情况）。
export function hasFromAfter(alias, from, sinceId) {
  for (const dir of [inboxNew(alias), inboxCur(alias)]) {
    for (const m of listMessages(dir)) { if (m && m.from === from && typeof m.id === 'string' && m.id > sinceId) return true }
  }
  return false
}
export function formatMessages(messages) {
  const now = Date.now()
  const lines = messages.map((m) => {
    const label = timeLabel(m.ts, now)
    const reply = m.reply_to ? ` ↩#${shortRef(m.reply_to)}` : ''
    const await_ = m.expects_reply ? ' ⏳期待回应(无相关信息可不回，发起方会超时自决)' : ''
    return `[#${shortRef(m.id)} ${m.from}→${m.to === 'broadcast' ? '广播' : '你'}${label ? ` · ${label}` : ''}${reply}${await_}] ${m.body}`
  })
  return `📨 来自邻居的新消息（当前 ${nowStamp(now)}）：\n${lines.join('\n')}\n${REMINDER}`
}
