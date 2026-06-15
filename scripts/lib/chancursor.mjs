import { readJson, atomicWriteJson } from './store.mjs'
import { chanCursorFile } from './paths.mjs'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

// channel 推送游标：与投递游标（cursor.mjs）完全独立。channel-server 只读它 + 推送 + 推进自己，
// 从不调 collectUnread/commit/moveMessage——消息 commit 仍由生命周期钩子独占。
// 缺省（无文件/坏文件）→ {broadcast:null, inbox:null}：null 表示尚无基线（main 启动时会写当前 max）。
export function readChanCursor(sid) {
  const c = readJson(chanCursorFile(sid))
  return { broadcast: c?.broadcast ?? null, inbox: c?.inbox ?? null }
}
export function writeChanCursor(sid, cur) {
  mkdirSync(dirname(chanCursorFile(sid)), { recursive: true })
  atomicWriteJson(chanCursorFile(sid), { broadcast: cur.broadcast ?? null, inbox: cur.inbox ?? null })
}
