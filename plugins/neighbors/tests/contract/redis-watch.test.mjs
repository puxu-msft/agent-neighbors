// tests/contract/redis-watch.test.mjs
// Redis WatchPort 契约复跑：与 fs-watch.test.mjs 同一 watchContract，证明 Redis 适配器在真实 Redis 上
// 满足同一等待语义（preexisting / timeout / onTick 早退 / change）。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
//
// makeTarget/trigger（Redis 版）：
//   makeTarget() → 返回一个 Redis 键名（${prefix}watchtarget:<n>）。
//   trigger(target) → client.set(target, ...) 既使该键产生 keyspace 通知，又（配合契约里的 JS 闭包谓词
//     先置 ready=true）让谓词翻真。轮询 tick 必抓到谓词翻真 → 契约稳过；通知只是让它更快。
import { test, beforeEach, after } from 'node:test'
import { watchContract } from './watch-contract.mjs'
import { getWatchPort, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

// 独立 namespace：多 Redis 契约文件并行跑、共享同一 DB 时靠各自 namespace 前缀隔离键空间。
const NS = 'test-watch'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

// 顶层探测：连一次；不可达则整套契约跳过。探测同时把单例 client 建好，供 makeTarget/trigger 直接用。
let redisUp = false
let probedClient = null
try {
  probedClient = await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

// makeTarget：返回一个 namespace 前缀下的 Redis 键名。adapter 会 best-effort 开 notify-keyspace-events。
let targetSeq = 0
const makeTarget = () => `${redisPrefix()}watchtarget:${++targetSeq}`

// trigger：SET 该键 → 触发 __keyspace@<db>__:<key> 通知，同时（契约已置 ready=true）使谓词翻真。
// 用已连接的 probedClient 直接 set（不打乱时序）；契约不 await trigger，故忽略其 promise。
const trigger = (target) => { probedClient.set(target, String(Date.now())).catch(() => {}) }

// node:test 包装器：Redis 不可达时跳过而非失败。
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const skippingTest = (name, fn) => test(name, { skip: skipReason }, fn)

watchContract(skippingTest, 'redis', () => getWatchPort(), makeTarget, trigger)
