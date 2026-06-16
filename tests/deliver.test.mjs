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

// ── group D byte-pin：formatMessages 批头/行格式/尾提醒的静态骨架逐字钉死（提取前验抄录、提取后验 byte）。
//    **行格式是 read(readLine) 的变体**：deliver 收件方用"你"（广播仍"广播"）、且带 expects_reply 尾标——分开未并。
test('formatMessages 批头 + 自律提醒尾 byte-pinned', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: new Date().toISOString(), from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.ok(t.startsWith('📨 来自邻居的新消息（当前 '), '批头前缀 byte')
  assert.ok(t.includes('）：\n'), '批头收尾 + 换行 byte')
  assert.ok(/\n（[^\n）]*）$/.test(t), '尾部附一行括号自律提醒（措辞不钉死，仅验结构）')
})
test('formatMessages 行格式骨架 byte-pinned（广播"广播" / 私信"你" / 回复标记 / 期待回应尾标）', () => {
  const fresh = new Date().toISOString()
  const bc = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: 'hi', reply_to: null }])
  assert.ok(bc.includes('[#234567 jade-owl→广播 · '), '广播行前缀 + 收件方"广播" byte')
  assert.ok(bc.includes('] hi'), '行尾 + body byte')
  const priv = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: 're', reply_to: '01ZZZZZZ999999' }])
  assert.ok(priv.includes('[#234567 jade-owl→你 · '), '私信行收件方"你" byte')
  assert.ok(priv.includes(' ↩#999999] re'), '回复标记 + 行尾 byte')
  const exp = formatMessages([{ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: 'q', reply_to: null, expects_reply: true }])
  assert.ok(exp.includes('⏳') && exp.includes('] q'), 'expects_reply 行带 ⏳ 期待回应标记 + 行尾 body（措辞不钉死）')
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
