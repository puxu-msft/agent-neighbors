// tests/contract/redis-self-liveness.test.mjs
// A 修复证明:生产路径 writeSelf（经 KVStore ns 'self'）在 Redis 后端**真把 self 记录落 Redis**，
// 从而 beat/onlineAliases/aliveState 在生产可用。修复前 writeSelf 是 FS 直写 → Redis kv:self 全空 →
// liveness 生产全失效（测试此前靠 raw client 种 kv:self 才绿，掩盖了此洞）。本测试直击该端到端路径。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../../common/lib/identity.mjs'
import { beat, aliveState } from '../../common/lib/heartbeat.mjs'
import { onlineAliases } from '../../common/lib/sessions.mjs'
import { __resetStores } from '../../common/lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../common/lib/storage/redis/conn.mjs'

const NS = 'test-self-live'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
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

t('writeSelf 经端口落 Redis kv:self（非 FS）', async () => {
  await writeSelf('sid1', 'amber-fox')
  const c = await getRedisClient()
  const raw = await c.get(`${redisPrefix()}kv:self:sid1`)
  assert.ok(raw, 'self 记录应真落 Redis kv:self')
  const rec = JSON.parse(raw)
  assert.equal(rec.alias, 'amber-fox')
  assert.equal(rec.beat_ts, undefined, 'writeSelf 不设 beat_ts（由 beat 单独建立）')
  assert.deepEqual(await readSelf('sid1'), rec, 'readSelf 经端口读同一记录')
})

t('writeSelf+beat → onlineAliases/aliveState 见会话 ENGAGED（生产 liveness 端到端）', async () => {
  await writeSelf('sid1', 'amber-fox')
  // beat 前:无 beat_ts → DEAD（干净 null，非 Lua 报错）
  assert.equal(await aliveState('amber-fox'), 'DEAD', 'beat 前无 beat_ts → DEAD')
  await beat('sid1')
  const online = await onlineAliases()
  assert.ok(online.some((o) => o.alias === 'amber-fox'), 'beat 后 onlineAliases 应见该会话')
  assert.equal(await aliveState('amber-fox'), 'ENGAGED', 'fresh server-TIME beat → ENGAGED')
})

t('resume：writeSelf 二次（patch 合并）保留既有 beat_ts → 仍 ENGAGED（不回退 DEAD）', async () => {
  await writeSelf('sid1', 'amber-fox')
  await beat('sid1') // 建 beat_ts
  await writeSelf('sid1', 'amber-fox') // resume 再写：patch 合并应保留 beat_ts
  assert.equal(await aliveState('amber-fox'), 'ENGAGED', 'resume 写不应抹掉 beat_ts 致 DEAD')
})
