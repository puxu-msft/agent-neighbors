// tests/contract/redis-liveness.test.mjs
// Redis LivenessStore 契约复跑：与 fs-liveness.test.mjs 同一 livenessContract，证明 Redis 适配器
// 在真实 Redis 上满足同一存活语义（beat / freshness / listFresh，no-op 早退）。
// 额外加一条 §6a 服务端 TIME 权威专项测试（契约不强制）。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { livenessContract } from './liveness-contract.mjs'
import { getLivenessStore, getKvStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../common/lib/storage/redis/conn.mjs'

// 独立 namespace：多 Redis 契约文件并行跑、共享同一 DB 时靠各自 namespace 前缀隔离键空间。
const NS = 'test-live'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

// 顶层探测：连一次；不可达则整套契约跳过。探测同时把单例 client 建好，
// 使后续 seed 能拿到已连接 client 并「同步」入队 SET（FIFO 早于 beat 的 EVAL）。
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
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

// seed：把 self 记录写进 Redis KV（${prefix}kv:self:${sid}），与 FS writeSelf 同义。
// 契约同步调用 seed(...)（不 await），随后 await s.beat(...)。
// node-redis v4 单连接 FIFO：seed 在 beat 之前被「调用」，故其 SET 命令先入写缓冲，
// 早于 beat 的 EVAL(GET...) —— 用已连接的 probedClient 直接 set（避免内部 await 打乱时序）。
// 返回 promise（契约虽不 await，但保留以便排错/不致未处理拒绝）。
const seed = (sid, alias) =>
  probedClient
    .set(`${redisPrefix()}kv:self:${sid}`, JSON.stringify({ alias, session_id: sid }))
    .catch(() => {})

// node:test 包装器：Redis 不可达时跳过而非失败。
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const skippingTest = (name, fn) => test(name, { skip: skipReason }, fn)

livenessContract(skippingTest, 'redis', () => getLivenessStore(), seed)

// §6a 服务端 TIME 权威专项：证明 beat_ts 取自 Redis 服务端时钟（数值 epoch-ms），
// 而非客户端 Date.now()/ISO 串。校验存储的 beat_ts 是数值且贴近 client.time()（服务端 TIME）。
skippingTest('[redis] §6a：beat_ts 为服务端 TIME（数值 epoch-ms，贴近 redis TIME，非客户端 ISO）', async () => {
  const s = getLivenessStore()
  seed('srv1', 'bob')
  await s.beat('srv1')

  // 读回寄生记录，取 beat_ts。
  const raw = await probedClient.get(`${redisPrefix()}kv:self:srv1`)
  const rec = JSON.parse(raw)

  // 数值而非 ISO 串（FS 是 ISO；Redis 是服务端 epoch-ms 数值 —— 这正是时间权威之变）。
  assert.equal(typeof rec.beat_ts, 'number', 'beat_ts 应为数值 epoch-ms（服务端 TIME），非 ISO 串')

  // 取服务端 TIME，确认 beat_ts 贴近它（几秒内），证明用的是服务端时钟而非任意客户端值。
  // node-redis v4 的 client.time() 返回 Date（带 .microseconds），其 getTime() 即服务端 epoch-ms。
  const serverTime = await probedClient.time()
  const serverNowMs = serverTime.getTime()
  assert.equal(typeof serverNowMs, 'number')
  assert.ok(!Number.isNaN(serverNowMs), '服务端 TIME 应解析为数值')
  assert.ok(Math.abs(serverNowMs - rec.beat_ts) < 5000, `beat_ts(${rec.beat_ts}) 应贴近服务端 TIME(${serverNowMs})`)

  // freshness 用同一服务端时钟，age 应小且非负。
  const age = await s.freshness('srv1')
  assert.equal(typeof age, 'number')
  assert.ok(age >= 0 && age < 5000, `freshness 应在 [0,5000)，实得 ${age}`)
})
