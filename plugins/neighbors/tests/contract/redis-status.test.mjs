// tests/contract/redis-status.test.mjs
// B 证明:status 经 KVStore ns 'status' 端口化后，Redis 后端下状态**真落 Redis**（跨机同步）。
// 此前 status.mjs FS 直写 → Redis 跨机下邻居看不到彼此状态。本测试直击该端到端路径。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setStatus, getStatus } from '../../lib/status.mjs'
import { __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-status'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs' // 恢复测试基线 fs（bun 单进程：delete→undefined 会让后续测试落新默认 redis 而污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})
beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

t('setStatus 经端口落 Redis kv:status；getStatus 跨机读；不存在→null', async () => {
  await setStatus('amber-fox', '写测试')
  const c = await getRedisClient()
  const raw = await c.get(`${redisPrefix()}kv:status:amber-fox`)
  assert.ok(raw, 'status 记录应真落 Redis kv:status')
  assert.equal(JSON.parse(raw).text, '写测试')
  const s = await getStatus('amber-fox')
  assert.equal(s.text, '写测试')
  assert.ok(s.ts, '带 ts')
  assert.equal(await getStatus('nobody'), null)
})

t('setStatus 覆盖更新', async () => {
  await setStatus('amber-fox', '一')
  await setStatus('amber-fox', '二')
  assert.equal((await getStatus('amber-fox')).text, '二')
})
