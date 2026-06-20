import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { writeCursor, readCursor } from '../lib/cursor.mjs'
import { collectUnread } from '../lib/deliver.mjs'
import { writeChannelLive } from '../lib/channelmark.mjs'
import { writeChanCursor } from '../lib/chancursor.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：播种经 store.publish、读断言经 store.list。用独立 namespace 隔离键空间。
const NS = 'test-hook-stop'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 播种/读断言走 store（子进程经 env 继承同 NS + redis 后端，读到同一键空间）。
const pubInbox = (alias, m) => getMessageStore().publish({ kind: 'inbox', alias, box: 'new' }, m)
const pubBcast = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
const listInbox = (alias) => getMessageStore().list({ kind: 'inbox', alias, box: 'new' })

let dir
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
  ensureDirs()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
function runHook(input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts/on-stop.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
async function seed() {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubInbox('amber-fox', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '有问题', reply_to: null })
}
t('有未读 decision:block 含提醒', async () => {
  await seed()
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block'); assert.match(p.reason, /有问题/); assert.match(p.reason, /不要为了回复/)
})
t('无未读放行', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '')
})
t('stop_hook_active 为真仍 block', async () => {
  await seed(); assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: true })).decision, 'block')
})

const CAP = { CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP: '2' }
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null })

t('续跑上限：私信 cap=2 → block,block,放行，且第3条仍未读(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubInbox('amber-fox', pm('01A', 'm1'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  await pubInbox('amber-fox', pm('01B', 'm2'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  await pubInbox('amber-fox', pm('01C', 'm3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.deepEqual((await listInbox('amber-fox')).map((m) => m.id), ['01C'])
})

t('续跑上限：广播 cap=2 命中上限不推进游标(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubBcast(bm('01A', 'b1'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  const { order: orderB } = await pubBcast(bm('01B', 'b2'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  await pubBcast(bm('01C', 'b3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  // 游标推进到第二条广播（cap 命中前已 commit 的最后一条）。Redis 下游标值是 _order seq（≠字面 id），故锚 orderB。
  assert.equal((await readCursor('sidA')).broadcast, orderB)
  assert.deepEqual((await collectUnread('sidA', 'amber-fox')).messages.map((m) => m.body), ['b3'])
})

// ── 内容去重（channel 模式标记新鲜时）──
function seedChannelLive(sid, chan) {
  writeChannelLive(sid, 'channel')
  return writeChanCursor(sid, chan)
}

t('channel 模式：全部未读都已被 channel 推送 → Stop 不 block，commit，重置链', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  // 私信 01A 落在 (Base, cursor] = 已推送 → display 空。Redis 下 _order 是 publish 铸的数值 seq（≠ 字面 id），
  // 故 chan 游标须用真实 _order 锚定推送区间：base = order-1（含下界 exclusive），cursor = order。
  const { order } = await pubInbox('amber-fox', pm('01A', 'already'))
  await seedChannelLive('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const out = runHook({ session_id: 'sidA', stop_hook_active: false }).trim()
  assert.equal(out, '', 'channel 已交付 → 不 block/不续跑')
  assert.deepEqual((await listInbox('amber-fox')).map((m) => m.id), [], '仍须 commit（移出 new）')
})

t('channel 模式：部分未读未被推送 → Stop block 且只注入 display 子集', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  await pubInbox('amber-fox', pm('00', 'backlog'))         // 显示（id≤Base）
  const { order } = await pubInbox('amber-fox', pm('02', 'pushed'))  // 抑制（落推送区间）
  await pubInbox('amber-fox', pm('03', 'notyet'))          // 显示（>cursor）
  // 推送区间锚定中间这条 'pushed' 的真实 _order：base=order-1、cursor=order → 仅它被抑制。
  await seedChannelLive('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block')
  assert.match(p.reason, /backlog/)
  assert.match(p.reason, /notyet/)
  assert.doesNotMatch(p.reason, /pushed/, '已推送不进 block reason')
  // 全部 commit（含已推送 02）→ new 清空
  assert.deepEqual((await listInbox('amber-fox')).map((m) => m.id), [])
})

t('auto 模式（marker=auto）→ 不去重，已推送也照常 block（Step-1 行为保留）', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await writeCursor('sidA', { broadcast: null })
  writeChannelLive('sidA', 'auto')
  const { order } = await pubInbox('amber-fox', pm('01A', 'would-be-pushed'))
  await writeChanCursor('sidA', { broadcast: null, inbox: order, broadcastBase: null, inboxBase: order - 1 })
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block')
  assert.match(p.reason, /would-be-pushed/)
})
