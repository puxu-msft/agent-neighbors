import { randomInt } from 'node:crypto'
import { getSessionStore } from './storage/index.mjs'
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

// 写本会话身份记录并即时建立存活，经 SessionStore.register（**单次原子操作:建记录 + 设后端正确 beat_ts**）。
// 关键(C-1 根因修复):identity 播种与 liveness 建立合一原子化——记录从不存在「有 alias 无 beat_ts」的中间态，
// 故 seed-then-crash 孤儿无从产生（旧版 writeSelf 不设 beat_ts、由随后单独 beat 建，两步之间崩溃留孤儿且永不回收）。
// register 写后端正确格式的 beat_ts（Redis=服务端数值），解决了「writeSelf 后端无关、无从知道格式」的初衷。
// 覆盖语义:resume 再调即刷新 beat_ts 为此刻（会话此刻活着，比保留旧 beat 更正确）。
// self+liveness 合一记录 session:self:<sid> 由 SessionStore 单端口拥有（§2.6）。
export async function writeSelf(sid, alias) {
  const now = new Date().toISOString()
  await getSessionStore().register(sid, { alias, session_id: sid, ts: now, state: 'active' })
}
export async function readSelf(sid) { return getSessionStore().readSelf(sid) }
export async function aliasForSession(sid) { return (await readSelf(sid))?.alias ?? null }

// 别名启动竞态：.self/<sid>.json 由 SessionStart 钩子写，MCP server 启动时可能尚未就绪。
// 轮询 aliasForSession 至非空或预算耗尽（默认 ~10s）。两个 server 共用做懒解析：
// channel 的 reply、chat 的 send/status/lock 都不信任模型给的 from，而是从注入的 sid 解析 .self 别名后注入。
export async function resolveAlias(sid, { tries = 40, gapMs = 250 } = {}) {
  if (!sid) return null
  for (let i = 0; i < tries; i++) {
    const a = await aliasForSession(sid)
    if (a) return a
    await new Promise((r) => setTimeout(r, gapMs))
  }
  return null
}
// 懒解析预算：默认 40×250ms；可经 env 缩短（主要供测试，免等满 10s）。
// 双读向后兼容：通用名 NEIGHBORS_ALIAS_* 优先，旧 channel 专用名 NEIGHBORS_CHAN_ALIAS_* 兜底
//（老用户若已设 CHAN_ 名不破）。空串经 Number('')=0 落回默认数值检查，安全。
export function aliasResolveBudget() {
  const tries = Number(process.env.NEIGHBORS_ALIAS_TRIES ?? process.env.NEIGHBORS_CHAN_ALIAS_TRIES)
  const gapMs = Number(process.env.NEIGHBORS_ALIAS_GAP_MS ?? process.env.NEIGHBORS_CHAN_ALIAS_GAP_MS)
  return {
    tries: Number.isInteger(tries) && tries > 0 ? tries : 40,
    gapMs: Number.isInteger(gapMs) && gapMs >= 0 ? gapMs : 250,
  }
}
