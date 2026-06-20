import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../lib/paths.mjs'
import { setStatus, getStatus, listWithStatus } from '../lib/status.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

// 阶段1 Redis 单后端：status/self 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-status'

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
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
  ensureDirs()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
t('set/get 覆盖', async () => {
  // status 按 sid keyed（§2.1）：setStatus(sid, alias, text) / getStatus(sid)。
  await setStatus('s-amber', 'amber-fox', '实现登录'); assert.equal((await getStatus('s-amber')).text, '实现登录')
  await setStatus('s-amber', 'amber-fox', '改为审查'); assert.equal((await getStatus('s-amber')).text, '改为审查')
})
t('get 不存在 null', async () => assert.equal(await getStatus('nobody'), null))
t('listWithStatus 联表活跃邻居与状态（含 statusTs）', async () => {
  await registerActive('amber-fox', 's1'); await registerActive('jade-owl', 's2')
  await setStatus('s1', 'amber-fox', '正在写测试') // 按 sid keyed
  const list = await listWithStatus()
  const a = list.find((x) => x.alias === 'amber-fox')
  assert.equal(a.text, '正在写测试')
  assert.ok(a.statusTs, '有状态者带 statusTs')
  assert.equal(list.find((x) => x.alias === 'jade-owl').text, null)
})
