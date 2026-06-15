import { readJson, atomicWriteJson } from './store.mjs'
import { chanCursorFile } from './paths.mjs'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

// channel 推送游标：与投递游标（cursor.mjs）完全独立。channel-server 只读它 + 推送 + 推进自己，
// 从不调 collectUnread/commit/moveMessage——消息 commit 仍由生命周期钩子独占。
// 形如 {broadcast, inbox, broadcastBase, inboxBase}：
//   - broadcast/inbox = 已推入 <channel> 的最大 id（防重推，泵每轮推进）。
//   - broadcastBase/inboxBase = channel server 启动时刻的 max id 基线（init 时写一次，此后永不变）。
//     基线划分"积压 vs 推送"：id ≤ Base 是启动前的积压（channel 从不推，钩子负责投递）；
//     Base < id ≤ cursor 是 channel 已推送（钩子去重抑制）。
// 缺省（无文件/坏文件）→ 四字段全 null：Base=null 表示 channel 从未启动（channelPushed 一律 false，绝不误抑制）。
export function readChanCursor(sid) {
  const c = readJson(chanCursorFile(sid))
  return {
    broadcast: c?.broadcast ?? null,
    inbox: c?.inbox ?? null,
    broadcastBase: c?.broadcastBase ?? null,
    inboxBase: c?.inboxBase ?? null,
  }
}
export function writeChanCursor(sid, cur) {
  mkdirSync(dirname(chanCursorFile(sid)), { recursive: true })
  atomicWriteJson(chanCursorFile(sid), {
    broadcast: cur.broadcast ?? null,
    inbox: cur.inbox ?? null,
    broadcastBase: cur.broadcastBase ?? null,
    inboxBase: cur.inboxBase ?? null,
  })
}

// 纯只读判定：消息 m 是否已由 channel 推送（即"在推送区间内"）。env-agnostic 钩子据此做内容去重。
//   广播消息（m.to==='broadcast'）按 broadcast 字段比较；其余（私信）按 inbox 字段比较。
//   推送区间：Base < m.id ≤ cursor。区间外（id ≤ Base 积压 / id > cursor 尚未推）→ false，钩子照常显示。
// 安全：Base 为 null（channel 从未启动）→ false（没推过任何东西，钩子全权投递，绝不误抑制丢显示）。
export function channelPushed(sid, m) {
  if (!m || typeof m.id !== 'string' || !m.id) return false
  const c = readChanCursor(sid)
  const isBroadcast = m.to === 'broadcast'
  const base = isBroadcast ? c.broadcastBase : c.inboxBase
  const cursor = isBroadcast ? c.broadcast : c.inbox
  if (base === null) return false // channel 从未启动：什么都没推
  return m.id > base && (cursor !== null && m.id <= cursor)
}
