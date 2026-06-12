import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { writeCursor } from '../scripts/lib/cursor.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input) {
  return execFileSync('node', [join(process.cwd(), 'scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
test('有未读私信注入', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
test('无未读无输出', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
test('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
