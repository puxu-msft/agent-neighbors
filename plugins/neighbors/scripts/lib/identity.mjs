import { randomInt } from 'node:crypto'
import { selfFile } from './paths.mjs'
import { atomicWriteJson, readJson } from './store.mjs'
import { ADJECTIVES, ANIMALS } from './aliases.mjs'

export function generateAlias(existing) {
  const used = new Set(existing)
  for (let i = 0; i < 64; i++) {
    const base = `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${ANIMALS[randomInt(ANIMALS.length)]}`
    if (!used.has(base)) return base
    for (let n = 2; n < 100; n++) { const c = `${base}-${n}`; if (!used.has(c)) return c }
  }
  return `${ADJECTIVES[0]}-${ANIMALS[randomInt(ANIMALS.length)]}-${randomInt(100000)}`
}
export function writeSelf(sid, alias) {
  const now = new Date().toISOString()
  atomicWriteJson(selfFile(sid), { alias, session_id: sid, ts: now, beat_ts: now, state: 'active' })
}
export function readSelf(sid) { return readJson(selfFile(sid)) }
export function aliasForSession(sid) { return readSelf(sid)?.alias ?? null }
