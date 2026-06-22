// tests/contract/redis-self-liveness.test.mjs
// A 修复证明:生产路径 writeSelf（经 SessionStore.register）在 Redis 后端**真把 self 记录落 Redis**，
// 从而 beat/onlineAliases/aliveState 在生产可用。修复前 writeSelf 是 FS 直写 → Redis self 全空 →
// liveness 生产全失效（测试此前靠 raw client 种 session 记录才绿，掩盖了此洞）。本测试直击该端到端路径。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../../lib/identity.mjs'
import { aliveState } from '../../lib/heartbeat.mjs'
import { onlineAliases } from '../../lib/sessions.mjs'
import { __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-self-live'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})
beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  // 隔离本机 PID registry → aliveState 纯按 Redis beat 判定（跨机持有者真实场景）。
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

t('writeSelf（register）经端口落 Redis session 记录（非 FS）+ 即设服务端 beat_ts', async () => {
  await writeSelf('sid1', 'amber-fox')
  const c = await getRedisClient()
  const raw = await c.get(`${redisPrefix()}session:self:sid1`)
  assert.ok(raw, 'self 记录应真落 Redis session:self:<sid>')
  const rec = JSON.parse(raw)
  assert.equal(rec.alias, 'amber-fox')
  assert.equal(typeof rec.beat_ts, 'number', 'register 原子设服务端数值 beat_ts（无 seed-then-crash 孤儿窗口）')
  assert.deepEqual(await readSelf('sid1'), rec, 'readSelf 经端口读同一记录')
})

t('writeSelf（register）即时建 beat_ts → onlineAliases/aliveState 见会话 ENGAGED（生产 liveness 端到端）', async () => {
  await writeSelf('sid1', 'amber-fox') // register 含初始 beat → 无需单独 beat
  const online = await onlineAliases()
  assert.ok(online.some((o) => o.alias === 'amber-fox'), 'writeSelf 后即见该会话')
  assert.equal(await aliveState('amber-fox'), 'ENGAGED', 'register 的 fresh server-TIME beat → ENGAGED')
})

t('resume：writeSelf（register）二次 → 覆盖刷新 beat_ts、仍 ENGAGED（不回退 DEAD）', async () => {
  await writeSelf('sid1', 'amber-fox') // 首次:register 建记录 + beat_ts
  await writeSelf('sid1', 'amber-fox') // resume:register 覆盖、刷新 beat_ts 为此刻（会话此刻活着）
  assert.equal(await aliveState('amber-fox'), 'ENGAGED', 'resume register 刷新 beat_ts → ENGAGED')
})
