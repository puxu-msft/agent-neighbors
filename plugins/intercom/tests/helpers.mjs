import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeSelf } from '../lib/identity.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'
import { claudeConfigDir } from '../lib/sessions.mjs'
import { joinProjectRoom } from '../lib/room.mjs'
import { getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

let seq = 0

// ── 共享 raw-seed 辅助（阶段2 beat 拆子键）──
// beat_ts 已从 self 主记录拆到独立子键 session:self:<sid>:beat（裸数值 epoch-ms）。契约里凡需「可控/陈旧
// beat_ts」（register 只会盖服务端 TIME，给不了可控值）的直写 fixture，统一经此辅助写**两键**，避免各处重复。
//   - seedSelfKey(sid, rec)：只写 self 主记录（rec 不应含 beat_ts；若含会被一并落在 self 键里，但生产读取
//     按 beat 子键算 freshness，self 里的 beat_ts 不影响存活——仅 readSelf 合并会被 beat 子键覆盖）。
//   - seedBeatKey(sid, beatMs)：写/盖 beat 子键＝指定 epoch-ms（缺省 Date.now()）。
//   - seedSelfWithBeat(sid, rec, beatMs)：写 self 主键(剥除 beat_ts) + beat 子键，一次到位。
export async function seedSelfKey(sid, rec) {
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:${sid}`, JSON.stringify(rec))
}
export async function seedBeatKey(sid, beatMs = Date.now()) {
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:${sid}:beat`, String(beatMs))
}
export async function delBeatKey(sid) {
  const c = await getRedisClient()
  await c.del(`${redisPrefix()}session:self:${sid}:beat`)
}
export async function seedSelfWithBeat(sid, rec, beatMs = Date.now()) {
  const { beat_ts, ...selfRec } = rec // 剥除 beat_ts：它住 beat 子键，不入 self 主记录
  await seedSelfKey(sid, selfRec)
  await seedBeatKey(sid, beatMs)
}

// 模拟一个活跃同作用域会话：claimAlias 建 alias→sid 映射（§2.1 寻址用，与 SessionStart 同序）+
// writeSelf 原子登记 self 主记录 + 即时新鲜 beat 子键（register 两键原子）→ ENGAGED + 在 PID 注册表写一条
// alive 记录（pid=本进程）。beat 拆子键后 registerActive 经 writeSelf→register 已两键原子，本身无需改。
export async function registerActive(alias, sid, cwd = process.env.INTERCOM_PROJECT_DIR) {
  const r = await claimAlias(alias, sid) // alias→sid 认领（send 寻址、status/inbox sid 解析依赖此映射，镜像真实 SessionStart）
  await writeSelf(sid, alias, r.version) // register（两键原子）已含初始 beat 子键 → ENGAGED，无需单独 beat；self 带 version（阶段4）
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${process.pid}-${seq++}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd }))
}
// 模拟 SessionStart 自动加入项目室 __project__（B2）：把 sid auto-join 进项目室（=广播全员室）。
// 广播投递（channel pump / collectUnread）现统一走房间机制，须本会话是 __project__ 成员才会扫到广播——
// 测试里凡需「收广播」的会话，先 joinProject(sid, alias)（基线=加入瞬间 max，不回放历史，沿用真实语义）。
export async function joinProject(sid, alias = null) {
  await joinProjectRoom({ sid, alias })
}
// 写一条指定 pid（可为死 pid）的注册表记录，用于验活测试。
export function registerRaw(sid, cwd, pid) {
  const sdir = join(claudeConfigDir(), 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, `mock-${pid}-${seq++}.json`), JSON.stringify({ pid, sessionId: sid, cwd }))
}
