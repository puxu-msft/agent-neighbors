// tests/contract/redis-lock-domain.test.mjs
// P6.1 域层集成：lockAcquire 在 backend=redis 下经工厂路由到 acquireViaAtomic，
// 且 reclaimable（经 Redis LivenessStore）正确驱动 steals —— 活持有者挡、DEAD 者被回收、reentrant。
// 验证 JS↔Lua 整合（steals 计算 + held/冲突/holderState 映射 + 工厂路由），补足适配器层 8 测试之上的整合面。
// 种子：raw client 直写 session:${sid}（self+liveness 合一记录）；localhost 下 client≈server 时钟，
// beat_ts 用数值 epoch-ms（与 §6a Redis 服务端 TIME 形态一致）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockAcquire } from '../../lib/locks.mjs'
import { __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'
import { seedSelfWithBeat } from '../helpers.mjs'

const NS = 'test-lock-dom'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  // 隔离本机 PID registry（clean temp dirs）→ localPidLiveness 读空注册表，aliveState 纯按 Redis beat 判定
  // （确定性；否则读真实 ~/.claude registry 会令活性判定不确定 → 偶发误判 DEAD → 误回收）。
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 种子一条 self 记录（liveness 合一）：ageMs=0 → 新鲜 ENGAGED；ageMs 极大 → DEAD（可回收）。
// 阶段2：beat_ts 已拆独立子键 → 写 self 主键(无 beat_ts) + beat 子键(Date.now()-ageMs)。
const plant = async (sid, alias, ageMs = 0) => {
  await seedSelfWithBeat(sid, { alias, session_id: sid, state: 'active' }, Date.now() - ageMs)
}
// 阶段5：holder 身份收口 sid——lockAcquire 收 holder={sid,alias}。各 plant(sid,alias) 的二元由此构。
const H = (sid, alias) => ({ sid, alias })

t('活持有者挡：父持有 → 子区段他人 held=false 报 holder', async () => {
  await plant('s1', 'h1', 0); await plant('s2', 'h2', 0)
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true)
  const r = await lockAcquire('path', 'src/auth/login', H('s2', 'h2'))
  assert.equal(r.held, false)
  assert.equal(r.holder, 'h1')
  assert.equal(r.conflictResource, 'src/auth')
})

t('DEAD 持有者被回收：死者持锁 → 活者经 steals 偷得', async () => {
  await plant('s1', 'h1', 3_000_000) // 远超 livenessTtl → DEAD → reclaimable
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true) // 死者建锁（建后即 DEAD）
  await plant('s2', 'h2', 0)
  assert.equal((await lockAcquire('path', 'src/auth/login', H('s2', 'h2'))).held, true, 'DEAD 持有者的重叠锁应被回收')
})

t('DEAD 同资源回收：死者持 src/auth → 活者取同一 src/auth held（同 canonical 回收，曾漏）', async () => {
  await plant('s1', 'h1', 3_000_000)
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true)
  await plant('s2', 'h2', 0)
  const r = await lockAcquire('path', 'src/auth', H('s2', 'h2')) // 完全相同的资源（同 lockId）
  assert.equal(r.held, true, 'DEAD 持有者的同 canonical 锁也应被回收（非报冲突）')
})

t('reentrant：活持有者重取同资源 → held reentrant（NX 失败→holder 自检）', async () => {
  await plant('s1', 'h1', 0)
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true)
  const r = await lockAcquire('path', 'src/auth', H('s1', 'h1'))
  assert.equal(r.held, true)
  assert.equal(r.reentrant, true)
})

t('不重叠并持：活两持有者各取不相交区段均 held', async () => {
  await plant('s1', 'h1', 0); await plant('s2', 'h2', 0)
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true)
  assert.equal((await lockAcquire('path', 'src/api', H('s2', 'h2'))).held, true)
})

t('并发竞速：两活持有者并发抢重叠区段 → 恰一胜（acquireViaAtomic 重试收敛）', async () => {
  await plant('s1', 'h1', 0); await plant('s2', 'h2', 0)
  const [a, b] = await Promise.all([
    lockAcquire('path', 'src/auth', H('s1', 'h1')),
    lockAcquire('path', 'src/auth/login', H('s2', 'h2')),
  ])
  const winners = [a, b].filter((r) => r.held)
  assert.equal(winners.length, 1, `应恰 1 胜，实得 ${winners.length}`)
  const loser = [a, b].find((r) => !r.held)
  assert.ok(loser.holder, '败者应报现持有者')
})

// 阶段5 核心收益（契约层）：别名复用不令死者锁假活。
// h1@s1 持锁 → s1 死 → 别名 h1 被新会话 s9（活）复用占用。reclaimable 按 holder_sid=s1（DEAD）→ 回收，
// 而非按别名 h1（经 s9 查到活）误判不可回收。旧 holder 裸别名实现下此测试 fail（死者锁假活、s2 取不到）。
t('别名复用不假活：死者(s1,h1)锁 + 别名 h1 被活 s9 复用 → reclaimable 按 sid 仍回收', async () => {
  await plant('s1', 'h1', 3_000_000) // s1 已 DEAD
  assert.equal((await lockAcquire('path', 'src/auth', H('s1', 'h1'))).held, true) // 死者建锁
  await plant('s9', 'h1', 0) // 别名 h1 被新会话 s9 复用且活（同别名 self 记录、新鲜 beat）
  await plant('s2', 'h2', 0)
  // 旧实现经 aliveState("h1") 查到 s9（活）→ held=false 报冲突；新实现经 aliveStateBySid("s1")=DEAD → 回收。
  const r = await lockAcquire('path', 'src/auth', H('s2', 'h2'))
  assert.equal(r.held, true, '死者锁按 holder_sid 判 DEAD → 被 s2 回收（非因别名复用误判活）')
})
