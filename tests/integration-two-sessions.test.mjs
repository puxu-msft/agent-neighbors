import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, inboxCur } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { writeCursor, readCursor } from '../common/lib/cursor.mjs'
import { collectUnread } from '../common/lib/deliver.mjs'
import { handlers } from '../plugins/neighbors/mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
async function poll(sid, alias) { const { messages, commit } = await collectUnread(sid, alias); await commit(); return messages.map((m) => m.body) }
async function join2() {
  ensureInbox('amber-fox'); await registerActive('amber-fox', 'sidA'); writeCursor('sidA', { broadcast: null })
  ensureInbox('jade-owl'); await registerActive('jade-owl', 'sidB'); writeCursor('sidB', { broadcast: null })
}
test('广播/私信/回信/收敛', async () => {
  await join2()
  await handlers.send({ from: 'amber-fox', to: 'broadcast', body: '大家好' })
  assert.deepEqual(await poll('sidB', 'jade-owl'), ['大家好'])
  assert.deepEqual(await poll('sidA', 'amber-fox'), [])
  await handlers.send({ from: 'amber-fox', to: 'jade-owl', body: '请审查' })
  assert.deepEqual(await poll('sidB', 'jade-owl'), ['请审查'])
  await handlers.send({ from: 'jade-owl', to: 'amber-fox', body: '已审查 OK' })
  assert.deepEqual(await poll('sidA', 'amber-fox'), ['已审查 OK'])
  assert.deepEqual(await poll('sidA', 'amber-fox'), [])
  assert.deepEqual(await poll('sidB', 'jade-owl'), [])
})
test('resume 保留广播游标不丢积压', async () => {
  await join2()
  await handlers.send({ from: 'jade-owl', to: 'broadcast', body: 'b1' })
  await handlers.send({ from: 'jade-owl', to: 'broadcast', body: 'b2' })
  await writeCursor('sidA', await readCursor('sidA'))
  assert.deepEqual(await poll('sidA', 'amber-fox'), ['b1', 'b2'])
})
test('私信无预建 inbox 也恰好投递一次（去重靠 new→cur 移动）', async () => {
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'hi', reply_to: null })
  const r = await collectUnread('s1', 'amber-fox')
  assert.deepEqual(r.messages.map((m) => m.body), ['hi'])
  await r.commit()
  assert.equal(listMessages(inboxNew('amber-fox')).length, 0)
  assert.equal(listMessages(inboxCur('amber-fox')).length, 1)
  assert.equal((await collectUnread('s1', 'amber-fox')).messages.length, 0) // 不重投
})
