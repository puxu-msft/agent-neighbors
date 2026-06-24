import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectUnread } from '../lib/deliver.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { registerActive, joinProject } from './helpers.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：消息/self/游标全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
// B2：广播=项目室 __project__——两会话先 joinProject（基线 null，先 join 再 send → 听后续广播）。
const NS = 'test-integration-2s'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 经 Redis 消息端口播种/读断言（替代裸 FS writeMessage/listMessages）。
// 信箱按 sid keyed（§2.1）：seedInboxNew/listInbox* 首参为收件会话 sid。
const seedInboxNew = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
const listInboxNew = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })
const listInboxCur = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'cur' })

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
async function poll(sid, alias) { const { messages, commit } = await collectUnread(sid, alias); await commit(); return messages.map((m) => m.body) }
async function join2() {
  await registerActive('amber-fox', 'sidA'); await joinProject('sidA')
  await registerActive('jade-owl', 'sidB'); await joinProject('sidB')
}
t('广播/私信/回信/收敛', async () => {
  await join2()
  // H2：sendMessage 携带 fromSid（=发送会话 sid），self-skip 按 sid（amber-fox=sidA、jade-owl=sidB）。
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'broadcast', body: '大家好' })
  assert.deepEqual(await poll('sidB', 'jade-owl'), ['大家好'])
  assert.deepEqual(await poll('sidA', 'amber-fox'), []) // 自己发的广播 self-skip（from_sid=sidA===本会话 sid）
  // P2P 私信现默认 wake:true（定向单收件人，归 channel）；本套验的是钩子投递的收敛回路，
  // 故显式 wake:false 走钩子路径（背景 DM）。wake 默认本身由 send-wake-default.test 覆盖。
  await sendMessage({ from: 'amber-fox', fromSid: 'sidA', to: 'jade-owl', body: '请审查', wake: false })
  assert.deepEqual(await poll('sidB', 'jade-owl'), ['请审查'])
  await sendMessage({ from: 'jade-owl', fromSid: 'sidB', to: 'amber-fox', body: '已审查 OK', wake: false })
  assert.deepEqual(await poll('sidA', 'amber-fox'), ['已审查 OK'])
  assert.deepEqual(await poll('sidA', 'amber-fox'), [])
  assert.deepEqual(await poll('sidB', 'jade-owl'), [])
})
t('广播积压不丢：join 后发的广播全数投到（按 _order）', async () => {
  await join2()
  await sendMessage({ from: 'jade-owl', fromSid: 'sidB', to: 'broadcast', body: 'b1' })
  await sendMessage({ from: 'jade-owl', fromSid: 'sidB', to: 'broadcast', body: 'b2' })
  // amber-fox（join 在 send 前，基线 null）→ 收齐两条积压，按 _order 序。
  assert.deepEqual(await poll('sidA', 'amber-fox'), ['b1', 'b2'])
})
t('私信无预建 inbox 也恰好投递一次（去重靠 new→cur 移动）', async () => {
  // 信箱按 sid keyed（§2.1）：collectUnread('s1',...) 读 inbox:s1，故 seed 按 s1。
  await seedInboxNew('s1', { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'hi', reply_to: null })
  const r = await collectUnread('s1', 'amber-fox')
  assert.deepEqual(r.messages.map((m) => m.body), ['hi'])
  await r.commit()
  assert.equal((await listInboxNew('s1')).length, 0)
  assert.equal((await listInboxCur('s1')).length, 1)
  assert.equal((await collectUnread('s1', 'amber-fox')).messages.length, 0) // 不重投
})
