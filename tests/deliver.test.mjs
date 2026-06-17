import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { collectUnread, formatMessages, broadcastShouldWake, hasUnread } from '../common/lib/deliver.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox('amber-fox')
})
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

test('取广播 id>游标 他人 + 私信 new 全部，排除自己', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01B', 'amber-fox', 'broadcast', '自己'))
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', '私信'))
  assert.deepEqual((await collectUnread('s1', 'amber-fox')).messages.map((m) => m.id).sort(), ['01A', '01C'])
})
test('commit 推进游标 + new→cur，二次为空（幂等）', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', '私信'))
  const r = await collectUnread('s1', 'amber-fox'); await r.commit()
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0)
  assert.equal(listMessages(inboxCur('amber-fox')).length, 1)
  assert.equal((await collectUnread('s1', 'amber-fox')).messages.length, 0)
})
test('崩溃残留对账：new∩cur 的 id 不重复投递，但仍 claim 清掉残留 new（FS claim 两步崩溃自愈）', async () => {
  // 模拟 FS claim 崩在「建 cur 后、删 new 前」：同一 id 同时在 new∩cur（cur=已认领=已投递过）。
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01S', 'jade-owl', 'amber-fox', '残留'))
  writeMessage(inboxCur('amber-fox'), inboxTmp('amber-fox'), { ...msg('01S', 'jade-owl', 'amber-fox', '残留'), claimed_ts: 't' })
  // 另有一条正常未认领的 new。
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01N', 'jade-owl', 'amber-fox', '新'))
  const r = await collectUnread('s1', 'amber-fox')
  assert.deepEqual(r.messages.map((m) => m.id).sort(), ['01N'], '残留(已认领)不重复投递；正常新消息照投')
  // 残留 01S 在 collectUnread 内即被自愈清掉（不待 commit）；只剩正常 01N 待 commit。
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id).sort(), ['01N'], '残留 new 即时自愈，仅留正常 new')
  await r.commit()
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0, 'commit 后 new 清空')
  assert.deepEqual(listMessages(inboxCur('amber-fox')).map((m) => m.id).sort(), ['01N', '01S'], '两 id 均在 cur')
})
test('崩溃残留对账·stranded-only：不投递、hasUnread 不误唤醒、即时自愈（不待 commit/不靠后续消息）', async () => {
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01S', 'jade-owl', 'amber-fox', '残留'))
  writeMessage(inboxCur('amber-fox'), inboxTmp('amber-fox'), { ...msg('01S', 'jade-owl', 'amber-fox', '残留'), claimed_ts: 't' })
  // hasUnread 与 collectUnread 投递判定对称：残留=已认领=非真未读 → 不唤醒（防自旋唤醒回归）。
  assert.equal(await hasUnread('s1', 'amber-fox'), false, 'stranded-only 不应被判为未读')
  const r = await collectUnread('s1', 'amber-fox')
  assert.equal(r.messages.length, 0, '残留不投递')
  // 即时自愈：collectUnread 内已 claim 清掉 orphan new（不待 commit、不靠后续消息）→ 杜绝 gcInboxCur 回收 cur 后 new 复活。
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0, '残留 new 即时自愈清掉')
  assert.deepEqual(listMessages(inboxCur('amber-fox')).map((m) => m.id), ['01S'], 'cur 保留(已认领历史，待 gc 按 claimed_ts 回收)')
})
test('formatMessages 含来源与自律提醒', () => {
  const t = formatMessages([msg('01A', 'jade-owl', 'broadcast', 'hello')])
  assert.match(t, /jade-owl/); assert.match(t, /hello/); assert.match(t, /不要无意义回信/)
})
test('formatMessages 显示 #编号与回复标记（线程化）', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 're', reply_to: '01ZZZZZZ999999' }])
  assert.match(t, /#234567/, '应显示消息自身短号')
  assert.match(t, /↩#999999/, '应显示回复标记')
})
test('formatMessages 带当前时间锚点 + 有效 ts 标相对·绝对', () => {
  const fresh = new Date().toISOString()
  const t = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.match(t, /新消息（当前 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}）：/, '头部当前时间锚点')
  assert.match(t, /· (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, '消息精简绝对时间')
})

// ── group D：formatMessages 批头/行格式/尾提醒的**结构骨架**（措辞 prose 不钉死，仅验结构）。
//    行格式是 query(queryLine) 的变体：deliver 收件方用"你"（广播用"广播"）、且带 expects_reply 尾标。
test('formatMessages 批头结构（📨 起 + 「）：」收尾 + 尾附一行括号提醒）', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: new Date().toISOString(), from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.ok(t.startsWith('📨'), '批头以 📨 起')
  assert.ok(t.includes('）：\n'), '批头以「）：」+换行收尾（时间锚点结构）')
  assert.ok(/\n（[^\n）]*）$/.test(t), '尾部附一行括号自律提醒（措辞不钉死，仅验结构）')
})
test('formatMessages 行格式结构骨架（#编号 / from→收件方 / 回复标记 / expects_reply 标记 / body）', () => {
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
test('broadcastShouldWake：wake=true 且有 _order → true', () => {
  assert.equal(broadcastShouldWake({ _order: '01', wake: true }), true)
})
test('broadcastShouldWake：wake 缺失（默认不唤醒，防惊群）→ false', () => {
  assert.equal(broadcastShouldWake({ _order: '01' }), false)
})
test('broadcastShouldWake：无 _order（坏消息）→ false', () => {
  assert.equal(broadcastShouldWake({ wake: true }), false)
})
test('broadcastShouldWake：null → false', () => {
  assert.equal(broadcastShouldWake(null), false)
})

// ── hasUnread × wake（broadcastShouldWake 重构后等价：广播仅 wake:true 唤醒；私信始终唤醒） ──
test('hasUnread：wake=false 广播不唤醒（防惊群）', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false)
})
test('hasUnread：wake=true 广播唤醒', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { ...msg('01A', 'jade-owl', 'broadcast', 'hi'), wake: true })
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
test('hasUnread：私信始终唤醒（无关 wake）', async () => {
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', '私信'))
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
