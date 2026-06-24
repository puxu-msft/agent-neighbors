// tests/contract/redis-liveness.test.mjs
// Redis SessionStore（含 liveness）契约复跑：证明 SessionStore 适配器在真实 Redis 上满足存活语义
// （beat / freshness / listFresh，no-op 早退）。R3：LivenessStore 并入 SessionStore，self+liveness 合一
// 记录键名 kv:self:<sid> → session:self:<sid>（语义零变化，仅键名）。
// 额外加一条 §6a 服务端 TIME 权威专项测试（契约不强制）。
// 关键：Redis 不可达时整套 SKIP（非 FAIL），使无 Redis 环境下 npm test 仍绿。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { livenessContract } from './liveness-contract.mjs'
import { getSessionStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

// 独立 namespace：多 Redis 契约文件并行跑、共享同一 DB 时靠各自 namespace 前缀隔离键空间。
const NS = 'test-live'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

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
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

// seed：把 self 记录写进 Redis（${prefix}session:self:${sid}），与 writeSelf 同义。
// 契约现 await seed(...)，随后 await s.beat(...) —— SET 在 beat 的 EVAL 前完成（比旧 FIFO 假设更稳）。
// 返回 promise 以便契约 await（也保留 .catch 防未处理拒绝）。
const seed = (sid, alias) =>
  probedClient
    .set(`${redisPrefix()}session:self:${sid}`, JSON.stringify({ alias, session_id: sid }))
    .catch(() => {})

// node:test 包装器：Redis 不可达时跳过而非失败。
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const skippingTest = (name, fn) => test(name, { skip: skipReason }, fn)

livenessContract(skippingTest, 'redis', () => getSessionStore(), seed)

// §6a 服务端 TIME 权威专项：证明 beat_ts 取自 Redis 服务端时钟（数值 epoch-ms），
// 而非客户端 Date.now()/ISO 串。校验存储的 beat_ts 是数值且贴近 client.time()（服务端 TIME）。
skippingTest('[redis] §6a：beat_ts 为服务端 TIME（数值 epoch-ms，贴近 redis TIME，非客户端 ISO）', async () => {
  const s = getSessionStore()
  await seed('srv1', 'bob')
  await s.beat('srv1')

  // 读回 beat 子键，取 beat_ts（阶段2：beat_ts 拆独立子键 session:self:<sid>:beat，非 self 主记录）。
  const raw = await probedClient.get(`${redisPrefix()}session:self:srv1:beat`)
  const rec = { beat_ts: Number(raw) }

  // 数值而非 ISO 串（beat 子键存服务端 epoch-ms 数值 —— 这正是时间权威之所在）。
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

// SCAN 物理隔离回归（R3 CRITICAL）：self 记录键 `session:self:<sid>` 必须用两段前缀，不可裸 `session:<sid>`，
// 否则 self 的 SCAN glob `session:*` 会串扫 `session:cont:<sid>`。阶段3：status 已并入 self（无独立 status 键），
// 故只剩 cont 兄弟键的隔离需验。本测试种一个活会话 + 其 status（并入 self）+ cont，断言 listFresh/listSelf 恰一条、无幻影。
skippingTest('[redis] SCAN 隔离：cont 兄弟键不污染 listFresh/listSelf（self 键两段前缀；status 已并入 self）', async () => {
  const s = getSessionStore()
  await s.register('only', { alias: 'amber-fox', session_id: 'only', ts: '2020-01-01T00:00:00Z', state: 'active' })
  await s.setStatus('only', { text: 'hi', ts: 't' }) // status patch 进 self（不再是独立键）
  await s.bumpChain('only')                           // cont 记录 {chain:1}
  const fresh = await s.listFresh()
  assert.equal(fresh.length, 1, 'listFresh 应恰一条 self（cont 不得串入）')
  assert.equal(fresh[0].sid, 'only', 'sid 应为真 sid，非 cont:only 幻影')
  assert.ok(!fresh.some((r) => /^cont:/.test(r.sid)), '不得含 cont: 幻影 sid')
  assert.equal((await s.getStatus('only')).text, 'hi', 'status 并入 self 后 getStatus 仍读得')
  const selves = await s.listSelf()
  assert.deepEqual(selves.map((r) => r.id), ['only'], 'listSelf 仅枚举 self 记录，不含 cont: 键')
})

// SCAN 隔离·beat 子键（阶段2 新碰撞源）：beat 子键 `session:self:<sid>:beat` 落在 `session:self:*` glob 下，
// 必须被结构化分区（selfSidFromKey：剥前缀后余串含冒号者非-self）剔除，绝不当成幻影 self。
// 含边角：sid 字面量恰为 'beat' 时，其 self 主键 `…self:beat` 不可被 endsWith(':beat') 式后缀过滤误剔。
skippingTest('[redis] SCAN 隔离：beat 子键不污染 listFresh/listSelf；sid="beat" 的 self 主键不被误剔', async () => {
  const s = getSessionStore()
  await s.register('a', { alias: 'amber-fox', session_id: 'a', ts: '2020-01-01T00:00:00Z', state: 'active' })   // 产 self:a + self:a:beat
  await s.register('beat', { alias: 'jade-owl', session_id: 'beat', ts: '2020-01-01T00:00:00Z', state: 'active' }) // sid 字面量='beat' → self:beat + self:beat:beat
  const fresh = await s.listFresh()
  const sids = fresh.map((r) => r.sid).sort()
  assert.deepEqual(sids, ['a', 'beat'], 'listFresh 恰两条真 self（a、beat），beat 子键不得作幻影串入')
  assert.ok(fresh.every((r) => typeof r.ageMs === 'number'), '两条均经 beat 子键算出数值 age（证 beat 子键被正确派生读取）')
  const selves = (await s.listSelf()).map((r) => r.id).sort()
  assert.deepEqual(selves, ['a', 'beat'], 'listSelf 恰两条 self 主记录，sid="beat" 的主键不被结构化分区误剔')
})

