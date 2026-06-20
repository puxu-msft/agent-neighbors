import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { runCondition } from '../lib/watch.mjs'
import { hasReply, maxInboxId, hasFromAfter } from '../lib/deliver.mjs'

// 阶段1 Redis 单后端：inbox new/cur 播种经 MessageStore.publish（box:'new'|'cur'），读断言经 deliver 端口。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-condwatch'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 信箱按 sid keyed（§2.1）：channel 用 sid 段；本组用 'amber-fox' 作会话 sid 占位（hasReply 等同传它）。
const pubInbox = (sid, box, m) => getMessageStore().publish({ kind: 'inbox', sid, box }, m)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
const msg = (id, reply_to) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'r', reply_to })

t('runCondition：谓词预先满足 → whyPreexisting', async () => {
  const r = await runCondition('s', { predicate: () => true, whyPreexisting: 'pre', timeoutMs: 500 })
  assert.equal(r.why, 'pre')
})
t('runCondition：无满足 → timeout', async () => {
  const r = await runCondition('s', { predicate: () => false, timeoutMs: 80 })
  assert.equal(r.why, 'timeout')
})
t('runCondition：tick 早退（onTick 返回非空）', async () => {
  let n = 0
  const r = await runCondition('s', { predicate: () => false, timeoutMs: 5000, tickMs: 15, onTick: () => (++n >= 2 ? 'gone' : null) })
  assert.equal(r.why, 'gone')
})
t('runCondition：tick 复查谓词命中（+ onTick 打拍副作用在跑）', async () => {
  let ticks = 0, flip = false
  setTimeout(() => { flip = true }, 40)
  const r = await runCondition('s', { predicate: () => flip, timeoutMs: 5000, tickMs: 15, onTick: () => { ticks++; return null }, whyMet: 'met' })
  assert.equal(r.why, 'met'); assert.ok(ticks >= 1, 'onTick 应已执行（打拍点）')
})

t('hasReply：new 或 cur 有 reply_to===reqId 即真', async () => {
  assert.equal(await hasReply('amber-fox', '01REQ'), false)
  await pubInbox('amber-fox', 'new', msg('02A', '01REQ'))
  assert.equal(await hasReply('amber-fox', '01REQ'), true)
  assert.equal(await hasReply('amber-fox', 'other'), false)
})
t('hasReply：应答已被移到 cur 仍能判出（不漏）', async () => {
  await pubInbox('amber-fox', 'cur', msg('02B', '01REQ'))
  assert.equal(await hasReply('amber-fox', '01REQ'), true)
})
t('maxInboxId：取 new∪cur 最大 _order；空→空串', async () => {
  assert.equal(await maxInboxId('amber-fox'), '')
  // _order 是 publish 铸的数值 seq（非字面 id）；捕获真实 order 锚定断言（cur 后发 → seq 更大）。
  await pubInbox('amber-fox', 'new', { id: '03A', ts: 't', from: 'x', to: 'amber-fox', body: 'a', reply_to: null })
  const { order } = await pubInbox('amber-fox', 'cur', { id: '03Z', ts: 't', from: 'y', to: 'amber-fox', body: 'b', reply_to: null })
  assert.equal(await maxInboxId('amber-fox'), order)
})
t('hasFromAfter：对端 sinceId 之后的新消息触发（容错未线程化应答）', async () => {
  await pubInbox('amber-fox', 'new', { id: '04A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '旧', reply_to: null })
  const since = await maxInboxId('amber-fox')
  assert.equal(await hasFromAfter('amber-fox', 'jade-owl', since), false, '无更新消息')
  await pubInbox('amber-fox', 'new', { id: '04B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '新(未线程化)', reply_to: null })
  assert.equal(await hasFromAfter('amber-fox', 'jade-owl', since), true, '对端发来新消息即触发')
  assert.equal(await hasFromAfter('amber-fox', 'other', since), false, '别人发的不算')
})
