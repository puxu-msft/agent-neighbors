import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { writeSelf } from '../scripts/lib/identity.mjs'
import { activeSessions, onlineAliases } from '../scripts/lib/sessions.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

let proj
beforeEach(() => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.NEIGHBORS_PROJECT_DIR = proj
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('onlineAliases 只返回 活跃+同作用域+有.self 的别名', () => {
  registerActive('jade-owl', 'sidJade')
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'other-')))
  registerActive('crimson-bear', 'sidOther', other)
  writeSelf('sidDead', 'dead-fox'); registerRaw('sidDead', proj, 2147483646)
  registerRaw('sidNoSelf', proj, process.pid)
  assert.deepEqual(onlineAliases().map((o) => o.alias).sort(), ['jade-owl'])
})
test('注册表目录不存在 → 空', () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.deepEqual(activeSessions(), [])
  assert.deepEqual(onlineAliases(), [])
})
