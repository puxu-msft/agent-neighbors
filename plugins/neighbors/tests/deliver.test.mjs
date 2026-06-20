import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { collectUnread, formatMessages, broadcastShouldWake, hasUnread } from '../lib/deliver.mjs'

// 阶段1 Redis 单后端：播种经 MessageStore.publish（broadcast / inbox:new），读断言经 store.list。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-deliver'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const pubB = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
// 信箱按 sid keyed（§2.1）：pubInbox/listInbox 首参为收件会话 sid。
const pubInbox = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)
const listInbox = (sid, box) => getMessageStore().list({ kind: 'inbox', sid, box })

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
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

t('取广播 id>游标 他人 + 私信 new 全部，排除自己', async () => {
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))
  await pubB(msg('01B', 'amber-fox', 'broadcast', '自己'))
  await pubInbox('s1', msg('01C', 'jade-owl', 'amber-fox', '私信'))
  assert.deepEqual((await collectUnread('s1', 'amber-fox')).messages.map((m) => m.id).sort(), ['01A', '01C'])
})
t('commit 推进游标 + new→cur，二次为空（幂等）', async () => {
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))
  await pubInbox('s1', msg('01C', 'jade-owl', 'amber-fox', '私信'))
  const r = await collectUnread('s1', 'amber-fox'); await r.commit()
  assert.equal((await listInbox('s1', 'new')).length, 0)
  assert.equal((await listInbox('s1', 'cur')).length, 1)
  assert.equal((await collectUnread('s1', 'amber-fox')).messages.length, 0)
})
// (删) FS maildir 两步 claim 崩溃残留对账（new∩cur 自愈 + O_EXCL 两步崩溃）属 FS 特有；
// Redis claim 是单 Lua 原子搬移、永不 new∩cur（见 lib/deliver.mjs：curIds 与 new 恒不相交，自愈支恒不入），
// 故「崩溃残留对账·new∩cur 自愈」「stranded-only 即时自愈」两用例在 Redis 下 vacuous，删除。
t('formatMessages 含来源与自律提醒', () => {
  const t = formatMessages([msg('01A', 'jade-owl', 'broadcast', 'hello')])
  assert.match(t, /jade-owl/); assert.match(t, /hello/); assert.match(t, /不要无意义回信/)
})
t('formatMessages 显示 #编号与回复标记（线程化）', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 're', reply_to: '01ZZZZZZ999999' }])
  assert.match(t, /#234567/, '应显示消息自身短号')
  assert.match(t, /↩#999999/, '应显示回复标记')
})
t('formatMessages 带当前时间锚点 + 有效 ts 标相对·绝对', () => {
  const fresh = new Date().toISOString()
  const t = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.match(t, /新消息（当前 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}）：/, '头部当前时间锚点')
  assert.match(t, /· (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, '消息精简绝对时间')
})

// ── group D：formatMessages 批头/行格式/尾提醒的**结构骨架**（措辞 prose 不钉死，仅验结构）。
//    行格式是 query(queryLine) 的变体：deliver 收件方用"你"（广播用"广播"）、且带 expects_reply 尾标。
t('formatMessages 批头结构（📨 起 + 「）：」收尾 + 尾附一行括号提醒）', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: new Date().toISOString(), from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.ok(t.startsWith('📨'), '批头以 📨 起')
  assert.ok(t.includes('）：\n'), '批头以「）：」+换行收尾（时间锚点结构）')
  assert.ok(/\n（[^\n）]*）$/.test(t), '尾部附一行括号自律提醒（措辞不钉死，仅验结构）')
})
t('formatMessages 行格式结构骨架（#编号 / from→收件方 / 回复标记 / expects_reply 标记 / body）', () => {
  const fresh = new Date().toISOString()
  const bc = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.match(bc, /\[#234567 jade-owl→.+\] hi/, '广播行：[# 短号 from→收件方 … ] body 结构')
  const priv = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: 're', reply_to: '01ZZZZZZ999999' }])
  assert.match(priv, /\[#234567 jade-owl→.+ ↩#999999\] re/, '私信行 + 回复标记结构')
  // 收件方标签按 to 映射（广播 vs 私信收件方）应**不同**——验映射行为，具体措辞不钉死。
  assert.notEqual(bc.match(/jade-owl→(.+?) · /)[1], priv.match(/jade-owl→(.+?) · /)[1], '广播与私信的收件方标签应不同')
  const exp = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: 'q', reply_to: null, expects_reply: true }])
  assert.ok(exp.includes('⏳') && exp.includes('] q'), 'expects_reply 行带 ⏳ 标记 + body（措辞不钉死）')
})


// ── broadcastShouldWake（共享谓词：广播是否应唤醒/推送 = 有 _order 且 wake=true。
//    只判 wake 资格，不含 from!==alias——那是按收件人 alias 的、留各调用点 hasUnread/pump，谓词不并入） ──
t('broadcastShouldWake：wake=true 且有 _order → true', () => {
  assert.equal(broadcastShouldWake({ _order: '01', wake: true }), true)
})
t('broadcastShouldWake：wake 缺失（默认不唤醒，防惊群）→ false', () => {
  assert.equal(broadcastShouldWake({ _order: '01' }), false)
})
t('broadcastShouldWake：无 _order（坏消息）→ false', () => {
  assert.equal(broadcastShouldWake({ wake: true }), false)
})
t('broadcastShouldWake：null → false', () => {
  assert.equal(broadcastShouldWake(null), false)
})

// ── hasUnread × wake（channel-centric A1）：唤醒归 channel（投一切 wake:true）。
//    hasUnread 仅认 wake:true（广播 + 私信），作 channel 兜底；wake:false 由钩子活动时投递、不 idle 唤醒。 ──
t('hasUnread：wake=false 广播不唤醒（防惊群）', async () => {
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false)
})
t('hasUnread：wake=true 广播唤醒', async () => {
  await pubB({ ...msg('01A', 'jade-owl', 'broadcast', 'hi'), wake: true })
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
t('hasUnread：wake=true 私信唤醒（channel 未生效时的兜底）', async () => {
  await pubInbox('s1', { ...msg('01C', 'jade-owl', 'amber-fox', '紧急'), wake: true })
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
t('hasUnread：wake=false 私信不 idle 唤醒（归钩子活动时投递）', async () => {
  await pubInbox('s1', msg('01D', 'jade-owl', 'amber-fox', 'fyi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false, 'wake:false 私信不打断 idle')
})
