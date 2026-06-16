import { randomInt } from 'node:crypto'
import { getKvStore, getLivenessStore } from './storage/index.mjs'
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

// 写本会话身份记录并即时建立存活，经 LivenessStore.register（**单次原子操作:建记录 + 设后端正确 beat_ts**）。
// 关键(C-1 根因修复):identity 播种与 liveness 建立合一原子化——记录从不存在「有 alias 无 beat_ts」的中间态，
// 故 seed-then-crash 孤儿无从产生（旧版 writeSelf 不设 beat_ts、由随后单独 beat 建，两步之间崩溃留孤儿且永不回收）。
// register 写后端正确格式的 beat_ts（FS=ISO / Redis=服务端数值），解决了「writeSelf 后端无关、无从知道格式」的初衷。
// 覆盖语义:resume 再调即刷新 beat_ts 为此刻（会话此刻活着，比保留旧 beat 更正确）。
export async function writeSelf(sid, alias) {
  const now = new Date().toISOString()
  await getLivenessStore().register(sid, { alias, session_id: sid, ts: now, state: 'active' })
}
export async function readSelf(sid) { return getKvStore().get({ ns: 'self', id: sid }) }
export async function aliasForSession(sid) { return (await readSelf(sid))?.alias ?? null }
