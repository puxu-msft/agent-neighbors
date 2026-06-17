import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { broadcastDir, broadcastTmpDir } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { readCursor } from '../common/lib/cursor.mjs'

let dir, cfg
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = dir
  delete process.env.NEIGHBORS_DIR
})
function runHook(script, input, extraEnv = {}) {
  return execFileSync('node', [join(process.cwd(), 'plugins', 'neighbors', 'scripts', script)], {
    input: JSON.stringify(input),
    env: { ...process.env, NEIGHBORS_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: cfg, NEIGHBORS_DIR: '', ...extraEnv },
    encoding: 'utf8',
  })
}
const aliasOf = (out) => JSON.parse(out).hookSpecificOutput.additionalContext.match(/你是邻居 \*\*(.+?)\*\*/)[1]

test('登记身份并注入；不创建占位 inbox/status/cursor', () => {
  const out = runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const p = JSON.parse(out)
  assert.equal(p.hookSpecificOutput.hookEventName, 'SessionStart')
  const alias = aliasOf(out)
  const base = join(dir, '.claude/neighbors')
  assert.ok(existsSync(join(base, '.self/sidA.json')), '.self 必建（可达性）')
  assert.ok(!existsSync(join(base, `inbox/${alias}`)), '不建占位 inbox')
  assert.ok(!existsSync(join(base, `status/${alias}.json`)), '不建占位 status')
  assert.ok(!existsSync(join(base, '.cursors/sidA.json')), '空项目无广播 → 不建游标')
})

test('已有广播时建游标防淹没', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })
  runHook('on-session-start.mjs', { session_id: 'sidB', source: 'startup' })
  assert.ok(existsSync(join(dir, '.claude/neighbors/.cursors/sidB.json')))
  assert.equal((await readCursor('sidB')).broadcast, '01A')
})

test('重入复用别名', () => {
  const a1 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' }))
  const a2 = aliasOf(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' }))
  assert.equal(a1, a2)
})

test('resume 刷新 .self mtime（H1：使陈旧门对活会话有效）', () => {
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })
  const sf = join(dir, '.claude/neighbors/.self/sidA.json')
  const old = (Date.now() - 31 * 86400 * 1000) / 1000
  utimesSync(sf, old, old)
  runHook('on-session-start.mjs', { session_id: 'sidA', source: 'resume' })
  assert.ok(Date.now() - statSync(sf).mtimeMs < 60_000, 'resume 后 .self mtime 应刷新为近期')
})

// ── group G：persona ctx 行为断言（含别名 + 工具清单 + 不再教填 from + 尾锚点结构）。
//    persona 文案随时可演化，不钉死整段 prose。
test('persona 工具清单含别名、不教填 from、附尾锚点（行为，不钉死措辞）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext
  const alias = ctx.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  for (const tool of ['`list`', '`send`', '`status`', '`lock`', '`query`']) assert.ok(ctx.includes(tool), `persona 应列工具 ${tool}`)
  assert.ok(!ctx.includes('from 必须填') && !/\bfrom=/.test(ctx), 'persona 不再教模型填 from（服务器自动解析）')
  assert.ok(/）$/.test(ctx.trimEnd()), 'persona 以括号锚点收尾（结构，措辞不钉死）')
})
test('persona idle-arm 提醒含 watcher-run 命令（agent 模式，行为）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  const alias = ctx.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.ok(ctx.includes(`node "/plug/root/scripts/watcher-run.mjs" sidA ${alias}`), `idle-arm 应含 watcher-run 命令（结构，措辞不钉死）:\n${ctx}`)
})
