import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { activeSessions, onlineAliases, registryLooksStale } from '../lib/sessions.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 阶段1 Redis 单后端：self 经 Redis 端口；PID 注册表仍是 OS 级 FS（与 Redis 无关）。
// 用独立 namespace 隔离 Redis 键空间，每个测试前 flush 本前缀（不 flushDb 全库）。
const NS = 'test-sessions'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

let proj
beforeEach(async () => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.NEIGHBORS_PROJECT_DIR = proj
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
function writeRegistry(name, content) {
  const sdir = join(process.env.CLAUDE_CONFIG_DIR, 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, name), content)
}
t('onlineAliases 只返回 活跃+有.self 的别名（DEAD/无.self 被排除）', async () => {
  await registerActive('jade-owl', 'sidJade')
  // (删) FS 跨作用域 .self 目录隔离（crimson-bear 写入 other 作用域被排除）属 FS 特有：
  // Redis listFresh 按 ns:self 键前缀 SCAN 全库、无项目作用域分区（房间/scope-keying 属后续阶段）。
  // 此处保留仍成立的两条排除：DEAD pid（有 .self 但 pid 死）、无 .self（仅注册表项）。
  await writeSelf('sidDead', 'dead-fox'); registerRaw('sidDead', proj, 2147483646) // 死 pid → DEAD
  registerRaw('sidNoSelf', proj, process.pid) // 仅注册表、无 .self → 不计入
  assert.deepEqual((await onlineAliases()).map((o) => o.alias).sort(), ['jade-owl'])
})
t('注册表目录不存在 → 空', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.deepEqual(activeSessions(), [])
  assert.deepEqual(await onlineAliases(), [])
})
t('registryLooksStale：无目录 → false（按"无人"处理，非格式坏）', () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.equal(registryLooksStale(), false)
})
t('registryLooksStale：有合规记录 → false', async () => {
  await registerActive('jade-owl', 'sidJade')
  assert.equal(registryLooksStale(), false)
})
t('registryLooksStale：仅有无法识别的 json → true（疑似平台格式变更）', () => {
  writeRegistry('weird-1.json', JSON.stringify({ session_id: 'x', PID: 1 })) // 字段名变了
  writeRegistry('weird-2.json', 'not json at all')
  assert.equal(registryLooksStale(), true)
})
t('registryLooksStale：混入一条合规记录 → false（部分可用不算坏）', async () => {
  writeRegistry('weird.json', JSON.stringify({ nope: 1 }))
  await registerActive('jade-owl', 'sidJade')
  assert.equal(registryLooksStale(), false)
})
t('非法 pid（负数/非整数）记录被跳过', () => {
  writeRegistry('neg.json', JSON.stringify({ sessionId: 'sidNeg', pid: -1, cwd: proj }))
  writeRegistry('float.json', JSON.stringify({ sessionId: 'sidFloat', pid: 3.14, cwd: proj }))
  assert.deepEqual(activeSessions(), [], '负/非整 pid 不计入活跃（不传给 process.kill）')
})
