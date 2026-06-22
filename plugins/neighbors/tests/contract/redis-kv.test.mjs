// tests/contract/redis-kv.test.mjs
// Redis KVStore 契约复跑：与 fs-kv.test.mjs 同一 kvContract，证明 Redis 适配器行为等价。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
//
// 时序要点：node:test 的 { skip } 在 test() 注册时即被求值，而 before() 钩子在注册之后才运行。
// 故这里在模块顶层用 top-level await 探测一次 Redis 可达性，再据此注册（跳过或运行）契约。
import { test, beforeEach, after } from 'node:test'
import { kvContract } from './kv-contract.mjs'
import { createKvBase } from '../../lib/storage/redis/kvbase.mjs'
import { __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'

// 独立 namespace：多个 Redis 契约文件并行跑、共享同一 DB 时，靠各自 namespace 前缀隔离键空间，
// 清理只删本前缀（__flushRedisNamespace），不 flushDb 全库，避免跨文件互相清空。
const NS = 'test-kv'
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
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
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

// kvbase 是内部基座（R3 后不再有公开 getKvStore 工厂）；契约直接对 createKvBase() 默认键 schema（kv:<ns>:<id>）跑。
kvContract(skippingTest, 'redis', () => createKvBase())
