import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { collectUnread, formatMessages } from '../common/lib/deliver.mjs'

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
  assert.match(t, /jade-owl/); assert.match(t, /hello/); assert.match(t, /不要为了回复/)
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
