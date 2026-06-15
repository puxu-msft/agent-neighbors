import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { writeCursor } from '../common/lib/cursor.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function runHook(input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'plugins/neighbors/scripts/on-post-tool-use.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const OFF = { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' } // 隔离投递路径，关掉 idle-watch 的 re-arm 提醒
test('有未读私信注入', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01A', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '请审查', reply_to: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF))
  assert.equal(p.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(p.hookSpecificOutput.additionalContext, /请审查/)
})
test('无未读无输出（投递路径；idle-watch 关闭）', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }, OFF).trim(), '')
})
test('未注册静默退出', () => assert.equal(runHook({ session_id: 'unknown', tool_name: 'Read' }).trim(), ''))
test('hook 模式（默认）+ watcher 未武装 → 无未读则无输出（re-arm 由 asyncRewake 钩子自动接管，不打扰 agent）', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  assert.equal(runHook({ session_id: 'sidA', tool_name: 'Read' }).trim(), '')
})
test('agent 模式 + watcher 未武装 → 无未读也注入 re-arm 提醒（旧版路径保留）', () => {
  writeSelf('sidA', 'amber-fox'); ensureInbox('amber-fox'); writeCursor('sidA', { broadcast: null })
  const p = JSON.parse(runHook({ session_id: 'sidA', tool_name: 'Read' }, { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' }))
  assert.match(p.hookSpecificOutput.additionalContext, /watcher 未武装/)
  assert.match(p.hookSpecificOutput.additionalContext, /watcher-run\.mjs/)
})
