import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { PROJECT_RID } from '../lib/room.mjs'
import { registerActive } from './helpers.mjs'

// wake 默认值「按目标分」（§8 唤醒轴）：
//   - 私信（定向单收件人）省略 wake → 默认 wake:true（立刻送达，无惊群之虞）。
//   - 广播 / 房间（多收件人）省略 wake → 默认 wake:false（惊群守卫）。
//   - 显式传入的 wake 永远优先于按目标的默认。
// 注：本套只验「sendMessage 写进消息的 m.wake」这一请求级落点，不验下游投递分轨（那由
// hook-*/room/project-room 套覆盖，且它们用显式 wake 直构消息、不经此默认）。
const NS = 'test-send-wake-default'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const inboxNew = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })
const roomMsg = async (rid, body) => (await getRoomStore().list(rid)).find((m) => m.body === body)

let dir, cfg
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.INTERCOM_PROJECT_DIR = dir
  process.env.CLAUDE_CONFIG_DIR = cfg
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.CLAUDE_CODE_SESSION_ID = 'sidA'
  process.env.INTERCOM_ALIAS_TRIES = '1'
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '0' // 关限频，免多发广播误触
  delete process.env.INTERCOM_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.INTERCOM_ALIAS_TRIES
  delete process.env.INTERCOM_ALIAS_GAP_MS
  delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

// ── 私信：定向单收件人，省略 wake → 默认唤醒 ──
t('私信省略 wake → 默认 wake:true', async () => {
  await registerActive('amber-fox', 'sidA')
  await registerActive('jade-owl', 'sidB')
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'jade-owl', body: 'dm' })
  const m = (await inboxNew('sidB')).find((x) => x.body === 'dm')
  assert.equal(m.wake, true, '私信省略 wake 应默认唤醒（定向单收件人）')
})

t('私信显式 wake:false → 覆盖默认（背景 FYI 不打断）', async () => {
  await registerActive('amber-fox', 'sidA')
  await registerActive('jade-owl', 'sidB')
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'jade-owl', body: 'dm', wake: false })
  const m = (await inboxNew('sidB')).find((x) => x.body === 'dm')
  assert.ok(!m.wake, '显式 wake:false 应覆盖私信默认（不写 wake 标记）')
})

// ── 广播：多收件人，省略 wake → 默认不唤醒（惊群守卫）──
t('广播省略 wake → 默认 wake:false', async () => {
  await registerActive('amber-fox', 'sidA')
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'broadcast', body: 'bcast' })
  const m = await roomMsg(PROJECT_RID, 'bcast')
  assert.ok(!m.wake, '广播省略 wake 应默认不唤醒（惊群守卫）')
})

t('广播显式 wake:true → 覆盖默认', async () => {
  await registerActive('amber-fox', 'sidA')
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'broadcast', body: 'bcast', wake: true })
  const m = await roomMsg(PROJECT_RID, 'bcast')
  assert.equal(m.wake, true, '显式 wake:true 应覆盖广播默认')
})

// ── 房间：多收件人，省略 wake → 默认不唤醒 ──
t('房间省略 wake → 默认 wake:false', async () => {
  await registerActive('amber-fox', 'sidA')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: '#dev', body: 'rmsg' })
  const m = await roomMsg('dev', 'rmsg')
  assert.ok(!m.wake, '房间省略 wake 应默认不唤醒（惊群守卫）')
})

t('房间显式 wake:true → 覆盖默认', async () => {
  await registerActive('amber-fox', 'sidA')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: '#dev', body: 'rmsg', wake: true })
  const m = await roomMsg('dev', 'rmsg')
  assert.equal(m.wake, true, '显式 wake:true 应覆盖房间默认')
})
