// tests/contract/redis-xmachine.test.mjs
// P6.5 跨机集成（capstone）：两 actor（sA/sB，模拟两台机器）共享同一 Redis namespace（repoKey），
// 端到端验证跨机不变量——关键是「不依赖客户端墙钟」：
//   · 排序用 seq（服务端 INCR），ULID 内嵌的各机墙钟偏移不影响顺序；
//   · 存活用服务端 TIME（redis TIME），跨机单时钟可比；
//   · 锁/别名经 Redis 原子原语，跨进程/跨机唯一。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockAcquire } from '../../lib/locks.mjs'
import { claimAlias } from '../../lib/alias-claim.mjs'
import { collectUnread } from '../../lib/deliver.mjs'
import { joinProjectRoom, PROJECT_RID } from '../../lib/room.mjs'
import { getMessageStore, getRoomStore, getSessionStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-xmachine'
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
  // 隔离本机 PID registry：clean temp CLAUDE_CONFIG_DIR/NEIGHBORS_PROJECT_DIR → localPidLiveness 读空注册表，
  // aliveState 纯按 Redis beat 新鲜度判定（确定性；否则读到真实 ~/.claude 会令存活判定不确定）。
  // 这也正是跨机持有者（无本机 PID）的真实场景：活性全靠服务端 TIME beat。
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 模拟某机器的活会话：直接种 self 记录（liveness 合一），beat_ts 给服务端可比的 epoch-ms。
const liveSession = async (sid, alias) => {
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:${sid}`, JSON.stringify({ alias, session_id: sid, state: 'active', beat_ts: Date.now() }))
}

t('排序抗时钟偏移：机器A 发"晚序"ULID、机器B 后发"早序"ULID → 读者按 seq 得 [A,B]（非 id 序）', async () => {
  const ms = getMessageStore()
  // B2：广播=项目室 __project__——读者须先 join（基线 null，听后续）。A 机墙钟超前 → ULID 偏大；B 机墙钟滞后 → ULID 偏小。但 B 后发 → seq 更大。
  await joinProjectRoom({ sid: 'reader', alias: null })
  await getRoomStore().post(PROJECT_RID, { id: 'ZZZ-from-A', ts: 't', from: 'mach-a', to: 'broadcast', body: 'A-first', reply_to: null })
  await getRoomStore().post(PROJECT_RID, { id: 'AAA-from-B', ts: 't', from: 'mach-b', to: 'broadcast', body: 'B-second', reply_to: null })
  const { messages } = await collectUnread('reader', 'mach-c')
  assert.deepEqual(messages.map((m) => m.body), ['A-first', 'B-second'], 'seq 序应胜过 ULID 序（后者会得 [B,A]）')
})

t('锁跨机原子：两机并发抢重叠区段 → 恰一胜（无跨进程双授）', async () => {
  await liveSession('sA', 'mach-a'); await liveSession('sB', 'mach-b')
  const [a, b] = await Promise.all([
    lockAcquire('path', 'src/shared', 'mach-a'),
    lockAcquire('path', 'src/shared/sub', 'mach-b'),
  ])
  assert.equal([a, b].filter((r) => r.held).length, 1, '跨机重叠并发应恰一胜')
})

t('存活用服务端 TIME：beat_ts 为服务端 epoch-ms 数值，跨机 freshness 与客户端墙钟无关', async () => {
  const c = await getRedisClient()
  // A 机种 self（客户端墙钟），再走 SessionStore.beat（服务端 TIME 盖 beat_ts）。
  await c.set(`${redisPrefix()}session:self:sA`, JSON.stringify({ alias: 'mach-a', session_id: 'sA', state: 'active', beat_ts: 0 }))
  await getSessionStore().beat('sA', { state: 'active' })
  const fresh = await getSessionStore().listFresh()
  const recA = fresh.find((r) => r.sid === 'sA')
  assert.ok(recA, 'A 应在 listFresh 中')
  assert.equal(typeof recA.beat_ts, 'number', 'beat_ts 为服务端数值时间（非客户端 ISO）')
  // 服务端时钟参照：localhost 下 server≈client，用 Date.now() 作参照（c.time() 的 JS 包装返回 Date，
  // 非 [秒,微秒]——生产用的是 Lua 内 redis.call('TIME') 数组，不走此包装）。
  assert.ok(Math.abs(recA.beat_ts - Date.now()) < 5000, 'beat_ts 贴近服务端时钟（±5s）')
  assert.ok(recA.ageMs !== null && recA.ageMs < 5000, 'freshness 新鲜（服务端单时钟算 age）')
})

t('别名跨机唯一：A 认领 shared-name 后 B 认领同名被挡', async () => {
  await liveSession('sA', 'shared-name') // A 活着且持有该别名认领
  assert.equal(await claimAlias('shared-name', 'sA'), true)
  assert.equal(await claimAlias('shared-name', 'sB'), false, '活会话占用的别名跨机不可重认领')
})

t('wake 跨机：A 给 B 发 wake:true 私信 → 落入 B 的 sid 信箱（channel 投递目标）', async () => {
  const ms = getMessageStore()
  await liveSession('sB', 'mach-b')
  // 信箱按 sid keyed（§2.1）：投递到收件会话 sB 的信箱。wake:true 私信由 channel pump 投递+claim(true)；
  // 此处只验跨机寻址正确（消息确实进了 sB 的 new 信箱），唤醒投递由 channel 测试覆盖。
  await ms.post({ kind: 'inbox', sid: 'sB', box: 'new' }, { id: 'm1', ts: 't', from: 'mach-a', to: 'mach-b', body: 'hi', reply_to: null, wake: true })
  const news = await ms.list({ kind: 'inbox', sid: 'sB', box: 'new' })
  assert.ok(news.some((m) => m.id === 'm1' && m.wake === true), 'wake:true 定向私信落入收件 sid 信箱（跨机）')
})
