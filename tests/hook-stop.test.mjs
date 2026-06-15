import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, broadcastDir, broadcastTmpDir } from '../common/lib/paths.mjs'
import { writeMessage, listMessages } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { writeCursor, readCursor } from '../common/lib/cursor.mjs'
import { collectUnread } from '../common/lib/deliver.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'plugins/neighbors/scripts/on-stop.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
function seed() {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '有问题', reply_to: null })
}
test('有未读 decision:block 含提醒', () => {
  seed()
  const p = JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }))
  assert.equal(p.decision, 'block'); assert.match(p.reason, /有问题/); assert.match(p.reason, /不要为了回复/)
})
test('无未读放行', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }).trim(), '')
})
test('stop_hook_active 为真仍 block', () => {
  seed(); assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: true })).decision, 'block')
})

const CAP = { CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP: '2' }
const pm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'amber-fox', body, reply_to: null })
const bm = (id, body) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null })

test('续跑上限：私信 cap=2 → block,block,放行，且第3条仍未读(不丢)', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01A', 'm1'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01B', 'm2'))
  assert.equal(JSON.parse(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)).decision, 'block')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), pm('01C', 'm3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.deepEqual(listMessages(inboxNew('amber-fox')).map((m) => m.id), ['01C'])
})

test('续跑上限：广播 cap=2 命中上限不推进游标(不丢)', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01A', 'b1'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01B', 'b2'))
  runHook({ session_id: 'sidA', stop_hook_active: false }, CAP)
  writeMessage(broadcastDir(), broadcastTmpDir(), bm('01C', 'b3'))
  assert.equal(runHook({ session_id: 'sidA', stop_hook_active: false }, CAP).trim(), '')
  assert.equal(readCursor('sidA').broadcast, '01B')
  assert.deepEqual(collectUnread('sidA', 'amber-fox').messages.map((m) => m.body), ['b3'])
})
