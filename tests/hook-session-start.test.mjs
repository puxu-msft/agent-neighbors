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

// ── group G byte-pin：persona ctx 工具清单各句 + 尾锚点 + idle-arm 逐字钉死。
//    ctx 仅尾锚点含 nowStamp（时间戳）→ byte-pin 锚点前全部（startsWith 至时间戳前）+ 锚点静态尾（endsWith）。
//    字面 RHS 逐字抄自 on-session-start 原 inline 源（alias 已知则代入）——与生成逻辑独立 → 独立 oracle。
test('persona 工具清单 + 尾锚点 byte-pinned（hook 默认模式，无 idle-arm）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' })).hookSpecificOutput.additionalContext
  const alias = ctx.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  const prefix = `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：\`list\` 查看在线邻居及其当前任务；\`send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；\`status\` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；\`lock\`/\`lock_list\` 认领/查看区段锁，开工前避免与邻居改同一文件；\`read\` 手动翻看广播/私信历史（一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。注意：仅在你判断确实需要行动/回应时才处理/回复；否则继续手头的工作，不要无意义回信。（会话启动时间 `
  assert.ok(ctx.startsWith(prefix), `persona 前缀漂移:\n${ctx}`)
  assert.ok(ctx.endsWith('；list/read 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）'), `persona 锚点尾漂移:\n${ctx}`)
})
test('persona idle-arm 提醒 byte-pinned（agent 模式）', () => {
  const ctx = JSON.parse(runHook('on-session-start.mjs', { session_id: 'sidA', source: 'startup' },
    { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent', CLAUDE_PLUGIN_ROOT: '/plug/root' })).hookSpecificOutput.additionalContext
  const alias = ctx.match(/你是邻居 \*\*(.+?)\*\*/)[1]
  assert.ok(ctx.includes(`\n\n【idle 唤醒】为使你在等待用户输入（idle）时也能收到邻居消息，请立刻用后台任务武装 watcher：以 run_in_background 运行  node "/plug/root/scripts/watcher-run.mjs" sidA ${alias}  。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。`), `idle-arm 漂移:\n${ctx}`)
})
