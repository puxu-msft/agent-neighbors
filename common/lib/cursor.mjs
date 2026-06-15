import { cursorFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
export function readCursor(sid) {
  const c = readJson(cursorFile(sid))
  return { broadcast: c?.broadcast ?? null }
}
export function writeCursor(sid, cursor) {
  atomicWriteJson(cursorFile(sid), { broadcast: cursor.broadcast ?? null })
}
