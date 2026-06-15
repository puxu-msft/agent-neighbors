import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { watchPidFile, watchDir } from '../scripts/lib/paths.mjs'

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir; delete process.env.NEIGHBORS_DIR
})
function runHook(input) {
  return execFileSync('node', [join(process.cwd(), 'scripts/on-session-end.mjs')], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, NEIGHBORS_DIR: '' },
    encoding: 'utf8',
  })
}
test('SessionEnd 清理 watch pidfile（死 pid 不崩）', () => {
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('sidA'), String(2 ** 30)) // 极不可能存在的 pid
  runHook({ session_id: 'sidA' })
  assert.ok(!existsSync(watchPidFile('sidA')), 'pidfile 应被清理')
})
test('SessionEnd 无 pidfile / 无 sid 均静默不崩', () => {
  runHook({ session_id: 'sidB' }) // 无 pidfile
  runHook({}) // 无 sid
})
