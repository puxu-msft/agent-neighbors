import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

let dir, cfg
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
})
function runHook(script, input) {
  return execFileSync('node', [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
test('登记身份并注入', () => {
  const p = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' }))
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = p.hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.ok(existsSync(join(dir, '.claude/neighbors/.self/sidA.json')))
  assert.ok(existsSync(join(dir, `.claude/neighbors/inbox/${alias}/new`)))
  assert.ok(existsSync(join(dir, '.claude/neighbors/.cursors/sidA.json')))
})
test('重入复用别名', () => {
  const a1 = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  const a2 = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.equal(a1, a2)
})
