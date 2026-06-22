import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../lib/identity.mjs'
import { beat, aliveState } from '../lib/heartbeat.mjs'
import { getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 阶段1 Redis 单后端：self/beat 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-heartbeat'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

t('writeSelf（register）原子播种身份 + beat_ts；beat 刷新保留身份', async () => {
  await writeSelf('s1', 'amber-fox')
  const a = await readSelf('s1')
  assert.equal(a.alias, 'amber-fox'); assert.ok(a.beat_ts, 'register 原子建 beat_ts（无 seed-then-crash 窗口）'); assert.equal(a.state, 'active')
  await beat('s1', 'waiting')
  const b = await readSelf('s1')
  assert.equal(b.alias, 'amber-fox'); assert.equal(b.session_id, 's1')
  assert.equal(b.state, 'waiting'); assert.ok(b.beat_ts, 'beat 刷新 beat_ts')
})

t('beat：.self 不存在则 no-op（不创建）', async () => {
  await beat('ghost', 'active')
  assert.equal(await readSelf('ghost'), null)
})

t('aliveState：活 + beat 新鲜 → ENGAGED', async () => {
  await registerActive('amber-fox', 's1')
  assert.equal(await aliveState('amber-fox'), 'ENGAGED')
})

t('aliveState：pid 活但 beat 陈旧 → AMBIGUOUS', async () => {
  await registerActive('amber-fox', 's1')
  const self = await readSelf('s1')
  // beat_ts 数值 epoch-ms（Redis liveness 端口对其做算术；ISO 串会报错）。直写 session 记录改陈旧 beat。
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:s1`, JSON.stringify({ ...self, beat_ts: Date.now() - 3600_000 }))
  assert.equal(await aliveState('amber-fox'), 'AMBIGUOUS')
})

t('aliveState：无存活会话持此别名 → DEAD', async () => {
  await writeSelf('s1', 'amber-fox')
  registerRaw('s1', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 几乎不可能存在的 pid
  assert.equal(await aliveState('amber-fox'), 'DEAD')
})
