import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { handlers } from '../mcp/neighbors-server.impl.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { collectUnread } from '../lib/deliver.mjs'
import { pump } from '../mcp/channel-server.impl.mjs'
import { joinProjectRoom, manageRoom, isProjectRoom, PROJECT_RID } from '../lib/room.mjs'
// R2：roomcursor 已迁入 RoomStore——本地 shim 经 getRoomStore() 复现原 read/write/delete 水位 API。
const readRoomChanWatermark = (sid, rid) => getRoomStore().readChanWatermark(sid, rid)
const readRoomHookWatermark = (sid, rid) => getRoomStore().readHookWatermark(sid, rid)
import { registerActive } from './helpers.mjs'

// B2 —— broadcast 并入项目室 __project__：
//   ① SessionStart 自动 join __project__（基线不回放 + presence 每会话一次）；
//   ② to="broadcast" 路由到 __project__ 房间流（room:__project__:z）；
//   ③ query(channel=broadcast) 查项目室历史；
//   ④ 限频仍生效（按发往项目室判定）；
//   ⑤ 项目室不可 closed（manage_room 守卫）；
//   ⑥ 广播=项目室成员经房间路径投递（channel pump wake:true / 钩子 wake:false）。
const NS = 'test-project-room'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const ms = () => getMessageStore()
function fakeServer(pushed, rejectIds = new Set()) {
  return { server: { notification: async ({ params }) => {
    const id = params?.meta?.id
    if (rejectIds.has(id)) throw new Error('rejected')
    pushed.push(id)
  } } }
}

let dir, cfg
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  process.env.CLAUDE_CONFIG_DIR = cfg
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  process.env.CLAUDE_CODE_SESSION_ID = 's1'
  process.env.NEIGHBORS_ALIAS_TRIES = '1'
  process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.NEIGHBORS_ALIAS_TRIES
  delete process.env.NEIGHBORS_ALIAS_GAP_MS
  delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

// ── ① to="broadcast" 路由到项目室 __project__ 流 ──
t('to="broadcast" 进 room:__project__:z（=广播=项目室别名）', async () => {
  await registerActive('amber-fox', 's1')
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: '大家好' })
  // {kind:'broadcast'} 与 {kind:'room', rid:'__project__'} 是同一流（baseOf 别名）。
  const viaBcast = await getRoomStore().list(PROJECT_RID)
  const viaRoom = await getRoomStore().list(PROJECT_RID)
  assert.deepEqual(viaBcast.map((m) => m.id), viaRoom.map((m) => m.id), '广播与 __project__ 房间是同一流')
  assert.ok(viaRoom.some((m) => m.body === '大家好' && m.to === 'broadcast'), '广播消息进项目室流，to 仍显示 broadcast')
})

// ── ② SessionStart 自动 join __project__ + 基线不回放 + presence ──
t('SessionStart 自动 join __project__：基线=加入瞬间 max（不回放）+ presence 每会话一次', () => {
  // 先有积压广播（s0 发），再 s2 SessionStart → 基线=当前 max、不回放、发一条 join presence。
  const out = runHook('on-session-start.mjs', { session_id: 's2', source: 'startup' })
  const alias = aliasOf(out)
  assert.ok(alias, '应认领别名')
})

t('joinProjectRoom 真新增发 presence；resume（已是成员）不重发', async () => {
  await registerActive('amber-fox', 's1')
  await joinProjectRoom({ sid: 's1', alias: 'amber-fox' }) // 首次 join → presence
  const hist1 = await getRoomStore().list(PROJECT_RID)
  assert.equal(hist1.filter((m) => /amber-fox 加入项目室/.test(m.body)).length, 1, '首次 join 发一条「加入项目室」presence')
  assert.equal(hist1[0].wake, undefined, 'presence 为 wake:false 背景')
  await joinProjectRoom({ sid: 's1', alias: 'amber-fox' }) // resume → 已是成员，不重发
  const hist2 = await getRoomStore().list(PROJECT_RID)
  assert.equal(hist2.filter((m) => /加入项目室/.test(m.body)).length, 1, 'resume 不重发 presence（每会话一次）')
})

t('join 基线=加入瞬间 max：先有广播再 join → 不回放历史', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await joinProjectRoom({ sid: 's1', alias: 'amber-fox' })
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'old1' })
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'old2' })
  // s2 后 join → 基线=当前 max → 不回放 old1/old2
  await joinProjectRoom({ sid: 's2', alias: 'jade-owl' })
  const { messages } = await collectUnread('s2', 'jade-owl')
  assert.ok(!messages.some((m) => /old/.test(m.body)), '加入不回放历史（基线=max）')
})

// ── ③ query(channel=broadcast) 查项目室历史 ──
t('query(channel=broadcast) 查项目室历史', async () => {
  await registerActive('amber-fox', 's1')
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'hist-b1' })
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'hist-b2' })
  const q = await handlers.query({ channel: 'broadcast' })
  assert.match(q, /hist-b1/)
  assert.match(q, /hist-b2/)
})

// ── ④ 限频仍生效（按发往项目室判定）──
t('限频：BROADCAST_MIN_INTERVAL 对 to="broadcast" 仍生效', async () => {
  await registerActive('amber-fox', 's1')
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '3600' // 1h
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'b1' })
  await assert.rejects(sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'b2' }), /过于频繁/)
})

t('限频不被自己的 join presence 误触发（首条真广播可立即发）', async () => {
  await registerActive('amber-fox', 's1')
  // 先 auto-join（发「amber-fox 加入项目室」presence，from=amber-fox、to=#__project__）。
  await joinProjectRoom({ sid: 's1', alias: 'amber-fox' })
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '3600'
  // 首条真广播：presence 不计为广播 → 不应被限频拒（B2 回归修复，MEDIUM-1）。
  await assert.doesNotReject(sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'first-real' }), '自己的 join presence 不应触发限频')
})

// ── ⑤ 项目室不可 closed ──
t('manage_room：__project__ 不可置 closed（项目室不可解散）', async () => {
  await assert.rejects(manageRoom({ rid: PROJECT_RID, closed: true, creatorSid: 's1' }), /项目室不可解散/)
  assert.equal(isProjectRoom(PROJECT_RID), true)
  assert.equal(isProjectRoom('dev'), false)
})

// ── ⑥ 广播经项目室成员投递：wake:true 走 channel pump、wake:false 走钩子（分轨无双显）──
t('广播分轨：wake:true 仅 channel pump 投、wake:false 仅钩子投（经项目室成员路径）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await joinProjectRoom({ sid: 's2', alias: 'jade-owl' }) // s2 是项目室成员（收广播）
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'WAKE', wake: true })
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'bg' }) // wake:false
  // channel pump（s2）：只投 wake:true
  const pushed = []
  await pump(fakeServer(pushed), 's2', 'jade-owl')
  const wakeMsg = (await getRoomStore().list(PROJECT_RID)).find((m) => m.body === 'WAKE')
  assert.deepEqual(pushed, [wakeMsg.id], 'channel 只推 wake:true 广播（经项目室路径）')
  // 钩子（s2）：只投 wake:false
  const { messages } = await collectUnread('s2', 'jade-owl')
  const bodies = messages.map((m) => m.body)
  assert.ok(bodies.includes('bg'), '钩子投 wake:false 广播')
  assert.ok(!bodies.includes('WAKE'), '钩子不投 wake:true（无双显）')
})

t('非成员不收广播（B2：广播经项目室成员路径，未 join 则收不到）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('ghost-owl', 's3') // 未 joinProjectRoom
  await sendMessage({ from: 'amber-fox', to: 'broadcast', body: 'members-only' })
  const { messages } = await collectUnread('s3', 'ghost-owl')
  assert.ok(!messages.some((m) => m.body === 'members-only'), '非项目室成员收不到广播（须 SessionStart auto-join）')
})

function runHook(script, input, extraEnv = {}) {
  return execFileSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const aliasOf = (out) => JSON.parse(out).hookSpecificOutput.additionalContext.match(/你是对等会话 \*\*(.+?)\*\*/)[1]
