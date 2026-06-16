import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../common/lib/paths.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { activeSessions, onlineAliases, registryLooksStale } from '../common/lib/sessions.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

let proj
beforeEach(() => {
  proj = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.NEIGHBORS_PROJECT_DIR = proj
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
function writeRegistry(name, content) {
  const sdir = join(process.env.CLAUDE_CONFIG_DIR, 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, name), content)
}
test('onlineAliases 只返回 活跃+同作用域+有.self 的别名', async () => {
  await registerActive('jade-owl', 'sidJade')
  // 跨作用域会话：其 .self 落在另一作用域目录（§6.0 倒置后作用域由 .self 所在目录决定，
  // 而非注册表 cwd）——切 NEIGHBORS_PROJECT_DIR 使 crimson-bear 的 .self 写入 other 作用域。
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'other-')))
  process.env.NEIGHBORS_PROJECT_DIR = other
  await registerActive('crimson-bear', 'sidOther', other)
  process.env.NEIGHBORS_PROJECT_DIR = proj
  await writeSelf('sidDead', 'dead-fox'); registerRaw('sidDead', proj, 2147483646)
  registerRaw('sidNoSelf', proj, process.pid)
  assert.deepEqual((await onlineAliases()).map((o) => o.alias).sort(), ['jade-owl'])
})
test('注册表目录不存在 → 空', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.deepEqual(activeSessions(), [])
  assert.deepEqual(await onlineAliases(), [])
})
test('registryLooksStale：无目录 → false（按"无人"处理，非格式坏）', () => {
  process.env.CLAUDE_CONFIG_DIR = join(proj, 'nonexistent')
  assert.equal(registryLooksStale(), false)
})
test('registryLooksStale：有合规记录 → false', async () => {
  await registerActive('jade-owl', 'sidJade')
  assert.equal(registryLooksStale(), false)
})
test('registryLooksStale：仅有无法识别的 json → true（疑似平台格式变更）', () => {
  writeRegistry('weird-1.json', JSON.stringify({ session_id: 'x', PID: 1 })) // 字段名变了
  writeRegistry('weird-2.json', 'not json at all')
  assert.equal(registryLooksStale(), true)
})
test('registryLooksStale：混入一条合规记录 → false（部分可用不算坏）', async () => {
  writeRegistry('weird.json', JSON.stringify({ nope: 1 }))
  await registerActive('jade-owl', 'sidJade')
  assert.equal(registryLooksStale(), false)
})
test('非法 pid（负数/非整数）记录被跳过', () => {
  writeRegistry('neg.json', JSON.stringify({ sessionId: 'sidNeg', pid: -1, cwd: proj }))
  writeRegistry('float.json', JSON.stringify({ sessionId: 'sidFloat', pid: 3.14, cwd: proj }))
  assert.deepEqual(activeSessions(), [], '负/非整 pid 不计入活跃（不传给 process.kill）')
})
