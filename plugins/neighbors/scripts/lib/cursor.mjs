import { getKvStore } from './storage/index.mjs'
export async function readCursor(sid) {
  return { broadcast: (await getKvStore().get({ ns: 'cursor', id: sid }))?.broadcast ?? null }
}
export async function writeCursor(sid, cursor) {
  await getKvStore().put({ ns: 'cursor', id: sid }, { broadcast: cursor.broadcast ?? null })
}
