// tests/contract/redis-deliver.test.mjs
// P6.2a 域层：投递路径在 backend=redis 下按 _order(seq) 排序/游标，而非 msg.id(ULID)。
// 跨机正确性证明：先发的消息给较大 ULID、后发的给较小 ULID（模拟跨机墙钟偏移），
// 但 seq 由服务端 INCR 单调 → collectUnread 必须按 seq 排序（后发在后），而非按 id（否则会错序）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { collectUnread } from '../../lib/deliver.mjs'
import { getMessageStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'
import { joinProjectRoom } from '../../lib/room.mjs'

const NS = 'test-deliver'
process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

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

const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const bmsg = (id, body) => ({ id, ts: 't', from: 'x', to: 'broadcast', body, reply_to: null })

// B2：广播=项目室 __project__——收广播须先 join（基线=加入瞬间 max=null，从此听起、不回放）。
t('collectUnread 按 seq(_order) 排序：先发大 ULID、后发小 ULID → 仍 [先,后]（非 id 序）', async () => {
  const ms = getMessageStore()
  await joinProjectRoom({ sid: 's1', alias: null }) // join 在 publish 前 → 基线 null，听后续广播
  await ms.publish({ kind: 'broadcast' }, bmsg('ZZZ', 'first'))  // 先发，seq 大，ULID 大
  await ms.publish({ kind: 'broadcast' }, bmsg('AAA', 'second')) // 后发，seq 更大，ULID 小
  const { messages } = await collectUnread('s1', 'me')
  assert.deepEqual(messages.map((m) => m.body), ['first', 'second'], '应按 seq 序，而非 id 序（id 序会得 [second,first]）')
})

t('游标按 _order 推进：commit 后再 collect 无未读', async () => {
  const ms = getMessageStore()
  await joinProjectRoom({ sid: 's1', alias: null })
  await ms.publish({ kind: 'broadcast' }, bmsg('ZZZ', 'first'))
  await ms.publish({ kind: 'broadcast' }, bmsg('AAA', 'second'))
  const first = await collectUnread('s1', 'me')
  assert.equal(first.messages.length, 2)
  await first.commit()
  const second = await collectUnread('s1', 'me')
  assert.equal(second.messages.length, 0, '游标已过两条 seq → 无未读')
})
