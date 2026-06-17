// tests/contract/redis-message.test.mjs
// Redis MessageStore 契约复跑：与 fs-message.test.mjs 同一 messageContract，证明
// Redis 适配器在真实 Redis 上满足同一「序令牌无关」语义。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
//
// 时序要点：node:test 的 { skip } 在 test() 注册时即被求值，而 before() 钩子在注册后才运行。
// 故顶层 top-level await 探测一次可达性，再据此注册（跳过或运行）契约。
import { test, beforeEach, after } from 'node:test'
import { messageContract } from './message-contract.mjs'
import { getMessageStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'

// 独立 namespace：多个 Redis 契约文件并行跑、共享同一 DB 时，靠各自 namespace 前缀隔离键空间，
// 清理只删本前缀（__flushRedisNamespace），不 flushDb 全库，避免跨文件互相清空。
const NS = 'test-msg'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

// 顶层探测：尝试连接；不可达则 redisUp=false，整套契约跳过。
let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs' // 恢复测试基线 fs（bun 单进程：delete→undefined 会让后续测试落新默认 redis 而污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

// node:test 包装器：每个契约 test 注入 { skip }，Redis 不可达时跳过而非失败。
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const skippingTest = (name, fn) => test(name, { skip: skipReason }, fn)

messageContract(skippingTest, 'redis', () => getMessageStore())
