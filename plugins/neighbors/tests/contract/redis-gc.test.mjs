// tests/contract/redis-gc.test.mjs
// C 证明:gc 后端无关化后在 Redis 真回收（此前 gc.mjs FS 耦合 → Redis gc 为 no-op、存储泄漏）。
// gcInboxCur(删超期 cur)/gcDeadSessions(回收死会话 Redis 数据)。
// B2：广播 GC 收口为项目室 __project__ 的 gcRooms（room.test.mjs 详覆盖）——独立 gcBroadcast 已删。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gcInboxCur, gcDeadSessions } from '../../lib/gc.mjs'
import { getMessageStore, getSessionStore, __resetStores } from '../../lib/storage/index.mjs'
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

t('gcInboxCur：删 Redis cur 中超期已读私信（claimed_ts），留新近', async () => {
  const ms = getMessageStore()
  const now = Date.now()
  const cur = { kind: 'inbox', sid: 'sid-amy', box: 'cur' } // 信箱按 sid keyed（§2.1）
  await ms.post(cur, { id: 'old', ts: 't', from: 'y', to: 'amy', body: 'o', reply_to: null, claimed_ts: new Date(now - 10 * DAY).toISOString() })
  await ms.post(cur, { id: 'new', ts: 't', from: 'y', to: 'amy', body: 'n', reply_to: null, claimed_ts: new Date(now).toISOString() })
  await gcInboxCur(now, 7 * DAY)
  assert.deepEqual((await ms.list(cur)).map((m) => m.id), ['new'])
})

t('gcDeadSessions：回收 Redis 死会话数据（self/cursor/status/inbox），活会话保留', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid') // 活会话:.self 经端口落 Redis + beat + 活 PID 注册
  // 死会话:直接种 Redis（self 旧 beat_ts(31d)、cursor、status、inbox new）+ 死 PID 注册
  // §2.1：status/inbox 按 sid(deadSid) keyed（非 alias）。
  const oldBeat = Date.now() - 31 * DAY
  await c.set(`${redisPrefix()}session:self:deadSid`, JSON.stringify({ alias: 'dead-fox', session_id: 'deadSid', state: 'active', beat_ts: oldBeat }))
  await getSessionStore().setStatus('deadSid', { alias: 'dead-fox', text: 'x', ts: 't' })
  await getMessageStore().post({ kind: 'inbox', sid: 'deadSid', box: 'new' }, { id: 'm1', ts: 't', from: 'y', to: 'dead-fox', body: 'z', reply_to: null })
  registerRaw('deadSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30) // 死 PID
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.equal(await c.get(`${redisPrefix()}session:self:deadSid`), null, 'self 已回收')
  assert.equal(await c.get(`${redisPrefix()}session:status:deadSid`), null, 'status(按 sid) 已回收')
  assert.deepEqual((await getMessageStore().list({ kind: 'inbox', sid: 'deadSid', box: 'new' })).map((m) => m.id), [], 'inbox(含 new/)已回收')
  assert.ok(await c.get(`${redisPrefix()}session:self:liveSid`), '活会话 self 保留')
})

t('gcDeadSessions：跨机活会话(server-clock 仍新鲜,无本机 PID)→ 保留(不误杀)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid') // registry 非空
  // 跨机活会话:self 新鲜 beat_ts,但无本机 PID 注册（模拟另一台机器）
  await c.set(`${redisPrefix()}session:self:remoteSid`, JSON.stringify({ alias: 'remote-fox', session_id: 'remoteSid', state: 'active', beat_ts: Date.now() }))
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(await c.get(`${redisPrefix()}session:self:remoteSid`), 'server-clock 新鲜 → 即便无本机 PID 也保留(跨机活会话)')
})

t('gcDeadSessions：无 beat_ts 孤儿(ts 旧)→ ts 兜底回收(C-1 ②，回收者完备)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid')
  // 孤儿:有 alias/ts(旧)、无 beat_ts(模拟 seed-then-crash legacy；①后不再新产生，②保证 legacy 终被回收)
  await c.set(`${redisPrefix()}session:self:orphanSid`, JSON.stringify({ alias: 'orphan-fox', session_id: 'orphanSid', ts: new Date(Date.now() - 31 * DAY).toISOString() }))
  registerRaw('orphanSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.equal(await c.get(`${redisPrefix()}session:self:orphanSid`), null, '无 beat_ts 但 ts 旧 → listFresh 纳入(ageMs null)→ gc ts 兜底回收')
})

t('gcDeadSessions：无 beat_ts 孤儿(ts 新)→ 保留(新孤儿不误回收)', async () => {
  const c = await getRedisClient()
  await registerActive('live-fox', 'liveSid')
  await c.set(`${redisPrefix()}session:self:orphanSid`, JSON.stringify({ alias: 'orphan-fox', session_id: 'orphanSid', ts: new Date(Date.now()).toISOString() }))
  registerRaw('orphanSid', process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(await c.get(`${redisPrefix()}session:self:orphanSid`), '无 beat_ts 但 ts 新 → ts 兜底年龄<retention → 保留')
})
