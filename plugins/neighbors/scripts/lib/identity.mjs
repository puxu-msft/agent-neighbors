import { randomInt } from 'node:crypto'
import { getKvStore } from './storage/index.mjs'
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

// 写本会话身份记录，经 KVStore ns 'self'（后端无关）。用 patch 合并：首启创建、resume 保留既有 beat_ts。
// 关键：**不含 beat_ts**——存活由 LivenessStore.beat 单独建立（写后端正确的 beat_ts：FS=ISO 墙钟 / Redis=服务端
// TIME 数值）。writeSelf 无从知道后端时间权威；无 beat_ts 时 freshness 干净返回 null（而非 ISO 串令 Redis Lua
// 算术报错）。这也修复了「writeSelf 旧版 FS 直写 .self → Redis 后端下 self 记录不落 Redis、liveness 生产全空」。
export async function writeSelf(sid, alias) {
  const now = new Date().toISOString()
  await getKvStore().patch({ ns: 'self', id: sid }, { alias, session_id: sid, ts: now, state: 'active' })
}
export async function readSelf(sid) { return getKvStore().get({ ns: 'self', id: sid }) }
export async function aliasForSession(sid) { return (await readSelf(sid))?.alias ?? null }
