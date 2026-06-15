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
export function formatMessages(messages) {
  const now = Date.now()
  const lines = messages.map((m) => {
    const label = timeLabel(m.ts, now)
    const reply = m.reply_to ? ` ↩#${shortRef(m.reply_to)}` : ''
    return `[#${shortRef(m.id)} ${m.from}→${m.to === 'broadcast' ? '广播' : '你'}${label ? ` · ${label}` : ''}${reply}] ${m.body}`
  })
  return `📨 来自邻居的新消息（当前 ${nowStamp(now)}）：\n${lines.join('\n')}\n${REMINDER}`
}
