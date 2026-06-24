import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { collectPending, formatMessages } from '../lib/deliver.mjs'
import { joinProjectRoom, PROJECT_RID } from '../lib/room.mjs'

// 阶段1 Redis 单后端：播种经 MessageStore.publish（broadcast / inbox:new），读断言经 store.list。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
// B2：广播=项目室 __project__——收广播须先 joinProjectRoom（基线=加入瞬间 max；先 join 再 publish → 听后续）。
const NS = 'test-deliver'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const pubB = (m) => getRoomStore().post(PROJECT_RID, m)
// 信箱按 sid keyed（§2.1）：pubInbox/listInbox 首参为收件会话 sid。
const pubInbox = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
const listInbox = (sid, box) => getMessageStore().list({ kind: 'inbox', sid, box })

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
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
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })
// H2：self-skip 按 from_sid（会话稳定身份），非 from 别名。msgS 携带 from_sid 模拟「某 sid 发的」。
const msgS = (id, from, fromSid, to, body) => ({ id, ts: 't', from, to, body, reply_to: null, from_sid: fromSid })

t('取广播 id>游标 他人 + 私信 new 全部，排除自己（self-skip 按 from_sid）', async () => {
  await joinProjectRoom({ sid: 's1', alias: null }) // 先 join 项目室（基线 null）→ 听后续广播
  await pubB(msgS('01A', 'jade-owl', 's2', 'broadcast', 'hi')) // 他人 sid（s2）→ 收
  await pubB(msgS('01B', 'amber-fox', 's1', 'broadcast', '自己')) // 本会话 sid（s1）→ self-skip
  await pubInbox('s1', msgS('01C', 'jade-owl', 's2', 'amber-fox', '私信'))
  assert.deepEqual((await collectPending('s1')).messages.map((m) => m.id).sort(), ['01A', '01C'])
})
t('self-skip 按 sid 非别名：别名回收复用后旧同名别名消息仍投递（不误判自己）', async () => {
  // S1(sid1, amber)发广播后死、别名 amber 被 S2(sid2)认领。S2 投递时不得跳过 S1 那条（from_sid=sid1≠sid2）。
  await joinProjectRoom({ sid: 'sid2', alias: null })
  await pubB(msgS('01OLD', 'amber', 'sid1', 'broadcast', 'S1 当年发的')) // from 别名同为 amber，但 from_sid=sid1
  const got = (await collectPending('sid2')).messages.map((m) => m.id) // S2 也叫 amber，但 sid=sid2
  assert.deepEqual(got, ['01OLD'], '别名回收后，旧持有者的同名别名消息不被新会话当自己跳过')
})
t('私信别名回收用例：S1 发的私信落到回收该别名的 S2 信箱仍投递', async () => {
  await pubInbox('sid2', msgS('01DM', 'amber', 'sid1', 'bob', 'S1 发给 bob 的私信')) // from_sid=sid1，落 sid2 信箱
  const got = (await collectPending('sid2')).messages.map((m) => m.id)
  assert.deepEqual(got, ['01DM'], '信箱里 from_sid≠本会话 sid 的消息正常投（不因别名同名而跳过）')
})
t('命名室别名回收用例：S1 发的室消息对回收别名的 S2 仍投递', async () => {
  const ms = getMessageStore()
  await getRoomStore().register('dev')
  // S2(sid2, 别名 amber) 加入 dev（基线=当前 max=null）
  const { addMember } = await import('../lib/room.mjs')
  await addMember({ rid: 'dev', sid: 'sid2' })
  await getRoomStore().post('dev', msgS('01RM', 'amber', 'sid1', '#dev', 'S1 当年在 dev 发的'))
  const got = (await collectPending('sid2')).messages.map((m) => m.id)
  assert.deepEqual(got, ['01RM'], '命名室同名别名旧消息不被新会话当自己跳过')
})
t('commit 推进游标 + new→cur，二次为空（幂等）', async () => {
  await joinProjectRoom({ sid: 's1', alias: null })
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))
  await pubInbox('s1', msg('01C', 'jade-owl', 'amber-fox', '私信'))
  const r = await collectPending('s1'); await r.commit()
  assert.equal((await listInbox('s1', 'new')).length, 0)
  assert.equal((await listInbox('s1', 'cur')).length, 1)
  assert.equal((await collectPending('s1')).messages.length, 0)
})
t('collectPending commit = claim-then-collect：两次 commit 同一批 → 第一次抢到、第二次空（CAS 跨面去重）', async () => {
  // 模拟 channel/hook 两面**各自 scan 到同一批未认领消息**后并发 commit：每条一次原子 CAS 认领，只第一面抢到。
  await joinProjectRoom({ sid: 's1', alias: null })
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))      // 房间（单游标 CAS）
  await pubInbox('s1', msg('01C', 'jade-owl', 'amber-fox', '私信')) // 私信（maildir claim CAS）
  const a = await collectPending('s1')
  const b = await collectPending('s1') // 两面都扫到同一批（commit 尚未发生）
  const wonA = await a.commit()
  const wonB = await b.commit()
  assert.deepEqual(wonA.map((m) => m.body).sort(), ['hi', '私信'].sort(), '第一面 commit 抢到全部（房间 + 私信各 CAS 赢）')
  assert.deepEqual(wonB, [], '第二面 commit 全 CAS 输（已被第一面认领）→ 空、绝不重投')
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
