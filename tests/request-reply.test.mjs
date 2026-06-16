import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../plugins/neighbors/mcp/neighbors-server.mjs'
import { inboxNew } from '../common/lib/paths.mjs'
import { listMessages, shortRef } from '../common/lib/store.mjs'
import { formatMessages, hasReply } from '../common/lib/deliver.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})

test('send expects_reply → 写 expects_reply + 返回 --reply-to/--responder 武装指令', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  const r = await handlers.send({ from: 'amber-fox', to: 'jade-owl', body: '帮看下 auth', expects_reply: true })
  assert.match(r, /--reply-to /)
  assert.match(r, /--responder jade-owl/)
  const msgs = listMessages(inboxNew('jade-owl'))
  assert.equal(msgs.length, 1); assert.equal(msgs[0].expects_reply, true)
  assert.equal(await hasReply('jade-owl', 'nope'), false)
})
test('send 普通（无 expects_reply）→ 返回不变、不带 expects_reply', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  const r = await handlers.send({ from: 'amber-fox', to: 'jade-owl', body: 'hi' })
  assert.match(r, /已发送给 jade-owl/); assert.doesNotMatch(r, /--reply-to/)
  assert.equal(listMessages(inboxNew('jade-owl'))[0].expects_reply, undefined)
})
test('formatMessages 标注期待回应（中性，可不回）', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: 't', from: 'x', to: 'amber-fox', body: 'q', reply_to: null, expects_reply: true }])
  assert.match(t, /期待回应/); assert.match(t, /可不回/)
})
test('send 广播 expects_reply → 武装指令无 --responder', async () => {
  registerActive('amber-fox', 'sA')
  const r = await handlers.send({ from: 'amber-fox', to: 'broadcast', body: '谁熟悉 auth?', expects_reply: true })
  assert.match(r, /--reply-to /); assert.doesNotMatch(r, /--responder/)
})
// #1 回归：agent 只见 shortRef 并 thread 短 ref 进 reply_to，而 watcher 武装传入完整 ULID reqId。
// 修前 hasReply 全等比较（6 位 ≠ 26 位）永不命中，broadcast 期待回应（无 responder 兜底）必 timeout。
// 修后两侧归一到 shortRef → 命中。本测试钉死短-vs-全场景；写成 ≤6 字符全等则修前也会过，无回归价值。
test('#1 死角回归：reply_to 存 shortRef、reqId 为完整 ULID 时 hasReply 命中', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  const fullId = '01ABCDEFGHJKMNPQRSTVWXYZ12' // 26 位完整 ULID 形态；shortRef → 末 6 位
  // 回复方（jade-owl）只见 shortRef，把短 ref 线程化进 reply_to
  await handlers.send({ from: 'jade-owl', to: 'amber-fox', body: 're', reply_to: shortRef(fullId) })
  assert.equal(await hasReply('amber-fox', fullId), true) // broadcast 场景同样仅靠 hasReply 命中（无 responder）
  // 反例：不同 shortRef 的 reqId 不误配
  assert.equal(await hasReply('amber-fox', '01ZZZZZZZZZZZZZZZZZZZ000000'), false)
})
