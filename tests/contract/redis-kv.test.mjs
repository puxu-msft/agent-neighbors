// tests/contract/redis-kv.test.mjs
// Redis KVStore 契约复跑：与 fs-kv.test.mjs 同一 kvContract，证明 Redis 适配器行为等价。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
//
// 时序要点：node:test 的 { skip } 在 test() 注册时即被求值，而 before() 钩子在注册之后才运行。
// 故这里在模块顶层用 top-level await 探测一次 Redis 可达性，再据此注册（跳过或运行）契约。
import { test, beforeEach, after } from 'node:test'
import { kvContract } from './kv-contract.mjs'
import { getKvStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { __closeRedis, __flushRedis, getRedisClient } from '../../common/lib/storage/redis/conn.mjs'

// 顶层探测：尝试连接；不可达则 redisUp=false，整套契约跳过。
let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}

after(async () => {
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
  if (redisUp) await __flushRedis()
})

// node:test 包装器：每个契约 test 注入 { skip }，Redis 不可达时跳过而非失败。
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const skippingTest = (name, fn) => test(name, { skip: skipReason }, fn)

kvContract(skippingTest, 'redis', () => getKvStore())
