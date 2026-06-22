import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { joinProjectRoom, PROJECT_RID } from '../lib/room.mjs'
// R2：roomcursor 已迁入 RoomStore——本地 shim 经 getRoomStore() 复现原 read/write/delete 水位 API。
const readRoomHookWatermark = (sid, rid) => getRoomStore().readHookWatermark(sid, rid)
import { collectUnread } from '../lib/deliver.mjs'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：播种经 store.publish、读断言经 store.list。用独立 namespace 隔离键空间。
// channel-centric A1：钩子投**一切 wake:false**；广播读/写 hook 水位（双水位之一）。
// B2：广播=项目室 __project__——收广播须先 joinProjectRoom（基线 null，先 join 再 publish）；广播 hook 水位即 roomcur:hook:<sid>:__project__。
const NS = 'test-hook-stop'

// 顶层探测：Redis 不可达则整套 SKIP（无 Redis 环境 npm test 仍绿）。
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 播种/读断言走 store（子进程经 env 继承同 NS + redis 后端，读到同一键空间）。信箱按 sid keyed（§2.1）。
const pubInbox = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
const pubBcast = (m) => getRoomStore().post(PROJECT_RID, m)
const listInbox = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })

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
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '有问题', reply_to: null })
}
t('有未读 decision:block 含提醒', async () => {
  await seed()
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block'); assert.match(p.reason, /有问题/); assert.match(p.reason, /不要为了回复/)
})
t('无未读放行', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '')
})
t('stop_hook_active 为真仍 block', async () => {
  await seed(); assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: true })).decision, 'block')
})

const CAP = { CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP: '2' }
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null }) // wake:false → 钩子投

t('续跑上限：私信 cap=2 → block,block,放行，且第3条仍未读(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubInbox('sidA', pm('01A', 'm1'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  await pubInbox('sidA', pm('01B', 'm2'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  await pubInbox('sidA', pm('01C', 'm3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.deepEqual((await listInbox('sidA')).map((m) => m.id), ['01C'])
})

t('续跑上限：广播 cap=2 命中上限不推进 hook 水位(不丢)', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubBcast(bm('01A', 'b1'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  const { order: orderB } = await pubBcast(bm('01B', 'b2'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  await pubBcast(bm('01C', 'b3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  // hook 水位推进到第二条广播（cap 命中前已 commit 的最后一条）。Redis 下水位值是 _order seq（≠字面 id），故锚 orderB。
  assert.equal(await readRoomHookWatermark('sidA', PROJECT_RID), orderB)
  assert.deepEqual((await collectUnread('sidA', 'amber-fox')).messages.map((m) => m.body), ['b3'])
})

// ── wake 正交投递（channel-centric A1）：Stop 钩子只 block wake:false；wake:true 归 channel、钩子放行。 ──
t('Stop：纯 wake:true 广播 → 钩子放行（归 channel），不 block', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubBcast({ id: '01W', ts: 't', from: 'jade-owl', to: 'broadcast', body: 'wake-bcast', reply_to: null, wake: true })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '', 'wake:true 广播不由钩子 block（归 channel）')
})

t('Stop：wake:false 广播 → block 投递；夹心的 wake:true 跳过但 hook 水位越过它', async () => {
  await writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); await joinProjectRoom({ sid: 'sidA', alias: null })
  await pubBcast({ id: '01S', ts: 't', from: 'jade-owl', to: 'broadcast', body: 'silent-bcast', reply_to: null }) // wake:false
  await pubBcast({ id: '01W', ts: 't', from: 'jade-owl', to: 'broadcast', body: 'wake-bcast', reply_to: null, wake: true })
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block')
  assert.match(p.reason, /silent-bcast/, 'wake:false 广播须投递')
  assert.doesNotMatch(p.reason, /wake-bcast/, 'wake:true 广播不由钩子投')
  // hook 水位越过两条 max（含 wake:true），否则游标卡死
  assert.deepEqual((await collectUnread('sidA', 'amber-fox')).messages.map((m) => m.body), [], 'commit 后无 wake:false 残留')
})
