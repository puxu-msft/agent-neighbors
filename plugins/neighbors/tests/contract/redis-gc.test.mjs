// tests/contract/redis-gc.test.mjs
// C 证明:gc 后端无关化后在 Redis 真回收（此前 gc.mjs FS 耦合 → Redis gc 为 no-op、存储泄漏）。
// 三函数端到端:gcBroadcast(删已读广播)/gcInboxCur(删超期 cur)/gcDeadSessions(回收死会话 Redis 数据)。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gcBroadcast, gcInboxCur, gcDeadSessions } from '../../lib/gc.mjs'
import { writeChanWatermark, writeHookWatermark } from '../../lib/cursor.mjs'
import { getMessageStore, getKvStore, __resetStores } from '../../lib/storage/index.mjs'
import { registerActive, registerRaw } from '../helpers.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-gc'
const DAY = 86400 * 1000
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
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)
// 广播双水位（A1）：gcBroadcast 取 min(chan,hook)；测试「读到 _order=X」⟺ 两水位都到 X。
const writeCursor = async (sid, c) => { await writeChanWatermark(sid, c); await writeHookWatermark(sid, c) }

t('gcBroadcast：删活会话已读过的广播（_order<=水位线），留未读', async () => {
  const ms = getMessageStore()
  const r1 = await ms.publish({ kind: 'broadcast' }, { id: 'b1', ts: 't', from: 'x', to: 'broadcast', body: '1', reply_to: null })
  await ms.publish({ kind: 'broadcast' }, { id: 'b2', ts: 't', from: 'x', to: 'broadcast', body: '2', reply_to: null })
  await ms.publish({ kind: 'broadcast' }, { id: 'b3', ts: 't', from: 'x', to: 'broadcast', body: '3', reply_to: null })
  await registerActive('reader-fox', 'sR')
  const r2order = (await ms.list({ kind: 'broadcast' }))[1]._order
  await writeCursor('sR', { broadcast: r2order }) // 读到 b2(seq)
  void r1
  await gcBroadcast()
  assert.deepEqual((await ms.list({ kind: 'broadcast' })).map((m) => m.id), ['b3'], '删 b1,b2(<=水位线),留 b3')
})

t('gcInboxCur：删 Redis cur 中超期已读私信（claimed_ts），留新近', async () => {
  const ms = getMessageStore()
  const now = Date.now()
  const cur = { kind: 'inbox', sid: 'sid-amy', box: 'cur' } // 信箱按 sid keyed（§2.1）
  await ms.publish(cur, { id: 'old', ts: 't', from: 'y', to: 'amy', body: 'o', reply_to: null, claimed_ts: new Date(now - 10 * DAY).toISOString() })
  await ms.publish(cur, { id: 'new', ts: 't', from: 'y', to: 'amy', body: 'n', reply_to: null, claimed_ts: new Date(now).toISOString() })
  await gcInboxCur(now, 7 * DAY)
  assert.deepEqual((await ms.list(cur)).map((m) => m.id), ['new'])
})

t('gcDeadSessions：回收 Redis 死会话数据（self/cursor/status/inbox），活会话保留', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid') // 活会话:.self 经端口落 Redis + beat + 活 PID 注册
  // 死会话:直接种 Redis（self 旧 beat_ts(31d)、cursor、status、inbox new）+ 死 PID 注册
  // §2.1：status/inbox 按 sid(deadSid) keyed（非 alias）。
  const oldBeat = Date.now() - 31 * DAY
  await c.set(`${redisPrefix()}kv:self:deadSid`, JSON.stringify({ alias: 'dead-fox', session_id: 'deadSid', state: 'active', beat_ts: oldBeat }))
  await getKvStore().put({ ns: 'bccur:chan', id: 'deadSid' }, { broadcast: 5 })
  await getKvStore().put({ ns: 'bccur:hook', id: 'deadSid' }, { broadcast: 5 })
  await getKvStore().put({ ns: 'status', id: 'deadSid' }, { alias: 'dead-fox', text: 'x', ts: 't' })
  await getMessageStore().publish({ kind: 'inbox', sid: 'deadSid', box: 'new' }, { id: 'm1', ts: 't', from: 'y', to: 'dead-fox', body: 'z', reply_to: null })
  registerRaw('deadSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 死 PID
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.equal(await c.get(`${redisPrefix()}kv:self:deadSid`), null, 'self 已回收')
  assert.equal(await c.get(`${redisPrefix()}kv:bccur:chan:deadSid`), null, 'chan 水位已回收')
  assert.equal(await c.get(`${redisPrefix()}kv:bccur:hook:deadSid`), null, 'hook 水位已回收')
  assert.equal(await c.get(`${redisPrefix()}kv:status:deadSid`), null, 'status(按 sid) 已回收')
  assert.deepEqual((await getMessageStore().list({ kind: 'inbox', sid: 'deadSid', box: 'new' })).map((m) => m.id), [], 'inbox(含 new/)已回收')
  assert.ok(await c.get(`${redisPrefix()}kv:self:liveSid`), '活会话 self 保留')
})

t('gcDeadSessions：跨机活会话(server-clock 仍新鲜,无本机 PID)→ 保留(不误杀)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid') // registry 非空
  // 跨机活会话:self 新鲜 beat_ts,但无本机 PID 注册（模拟另一台机器）
  await c.set(`${redisPrefix()}kv:self:remoteSid`, JSON.stringify({ alias: 'remote-fox', session_id: 'remoteSid', state: 'active', beat_ts: Date.now() }))
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(await c.get(`${redisPrefix()}kv:self:remoteSid`), 'server-clock 新鲜 → 即便无本机 PID 也保留(跨机活会话)')
})

t('gcDeadSessions：无 beat_ts 孤儿(ts 旧)→ ts 兜底回收(C-1 ②，回收者完备)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid')
  // 孤儿:有 alias/ts(旧)、无 beat_ts(模拟 seed-then-crash legacy；①后不再新产生，②保证 legacy 终被回收)
  await c.set(`${redisPrefix()}kv:self:orphanSid`, JSON.stringify({ alias: 'orphan-fox', session_id: 'orphanSid', ts: new Date(Date.now() - 31 * DAY).toISOString() }))
  registerRaw('orphanSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.equal(await c.get(`${redisPrefix()}kv:self:orphanSid`), null, '无 beat_ts 但 ts 旧 → listFresh 纳入(ageMs null)→ gc ts 兜底回收')
})

t('gcDeadSessions：无 beat_ts 孤儿(ts 新)→ 保留(新孤儿不误回收)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid')
  await c.set(`${redisPrefix()}kv:self:orphanSid`, JSON.stringify({ alias: 'orphan-fox', session_id: 'orphanSid', ts: new Date(Date.now()).toISOString() }))
  registerRaw('orphanSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(await c.get(`${redisPrefix()}kv:self:orphanSid`), '无 beat_ts 但 ts 新 → ts 兜底年龄<retention → 保留')
})
