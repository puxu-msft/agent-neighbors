import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox } from '../scripts/lib/paths.mjs'
import { writeCursor, readCursor } from '../scripts/lib/cursor.mjs'
import { collectUnread } from '../scripts/lib/deliver.mjs'
import { handlers } from '../mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function poll(sid, alias) { const { messages, commit } = collectUnread(sid, alias); commit(); return messages.map((m) => m.body) }
function join2() {
  ensureInbox('amber-fox'); registerActive('amber-fox', 'sidA'); writeCursor('sidA', { broadcast: null })
  ensureInbox('jade-owl'); registerActive('jade-owl', 'sidB'); writeCursor('sidB', { broadcast: null })
}
test('广播/私信/回信/收敛', async () => {
  join2()
  await handlers.neighbors_send({ from: 'amber-fox', to: 'broadcast', body: '大家好' })
  assert.deepEqual(poll('sidB', 'jade-owl'), ['大家好'])
  assert.deepEqual(poll('sidA', 'amber-fox'), [])
  await handlers.neighbors_send({ from: 'amber-fox', to: 'jade-owl', body: '请审查' })
  assert.deepEqual(poll('sidB', 'jade-owl'), ['请审查'])
  await handlers.neighbors_send({ from: 'jade-owl', to: 'amber-fox', body: '已审查 OK' })
  assert.deepEqual(poll('sidA', 'amber-fox'), ['已审查 OK'])
  assert.deepEqual(poll('sidA', 'amber-fox'), [])
  assert.deepEqual(poll('sidB', 'jade-owl'), [])
})
test('resume 保留广播游标不丢积压', async () => {
  join2()
  await handlers.neighbors_send({ from: 'jade-owl', to: 'broadcast', body: 'b1' })
  await handlers.neighbors_send({ from: 'jade-owl', to: 'broadcast', body: 'b2' })
  writeCursor('sidA', readCursor('sidA'))
  assert.deepEqual(poll('sidA', 'amber-fox'), ['b1', 'b2'])
})
