// run-js.sh 行为测试(bash 包装):runtime 选择(probe bun→node / 两 env override / NI1 空值+无效值守卫)、
// 退出码/stdin/入口实参透传、无 runtime exit 0,+ 两条 bash 版新特性:
//   execfail 穿透(present-but-unrunnable 的 bun → 落到 node,不崩)、entry-guard(无入口实参 → exit 0 不挂死)。
// 纯 shell 行为、不碰 redis。用假 runtime 占 PATH 判 run-js.sh 到底 exec 了谁、是否透传 stdin/退出码。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const RUN_JS = fileURLToPath(new URL('../scripts/run-js.sh', import.meta.url))
const TARGET = fileURLToPath(new URL('../scripts/on-session-start.mjs', import.meta.url)) // 仅作路径实参,假 runtime 不真跑它

let work, fakeBoth, fakeNodeOnly, fakeUnrunnableBun, emptyDir, coreDirs

function writeFake(dir, name) { // 假 runtime:打印 PICKED=<名> ARGS=<入参>、透传 stdin、按 FAKE_EXIT 退出
  writeFileSync(join(dir, name), `#!/bin/sh\necho "PICKED=${name} ARGS=$*"\ncat\nexit \${FAKE_EXIT:-0}\n`, { mode: 0o755 })
}

before(() => {
  work = mkdtempSync(join(tmpdir(), 'runjs-'))
  fakeBoth = join(work, 'both'); mkdirSync(fakeBoth); writeFake(fakeBoth, 'bun'); writeFake(fakeBoth, 'node')
  fakeNodeOnly = join(work, 'nodeonly'); mkdirSync(fakeNodeOnly); writeFake(fakeNodeOnly, 'node')
  // execfail 场景:bun 存在且 +x(command -v 命中)但**不可 exec**——用坏 shebang 令 execve 返 ENOENT;
  // node 正常。bash 的 `shopt -s execfail` 使失败的 `exec bun` 返回而非杀壳 → 穿透到 node。
  fakeUnrunnableBun = join(work, 'unrunnable'); mkdirSync(fakeUnrunnableBun)
  writeFileSync(join(fakeUnrunnableBun, 'bun'), '#!/nonexistent-interp-xyz\necho SHOULD-NOT-RUN\n', { mode: 0o755 })
  writeFake(fakeUnrunnableBun, 'node')
  emptyDir = join(work, 'empty'); mkdirSync(emptyDir)
  coreDirs = '/usr/bin:/bin' // 假 runtime 用到的 cat 等 coreutils + bash 本体所在
})
after(() => { rmSync(work, { recursive: true, force: true }) })

// 跑 `bash run-js.sh [TARGET]`,注入受控 env。省略 target 用于 entry-guard 测试。
function runWrap({ path, env = {}, input = '', omitTarget = false } = {}) {
  const args = omitTarget ? [RUN_JS] : [RUN_JS, TARGET]
  return spawnSync('bash', args, { env: { PATH: path, ...env }, input, encoding: 'utf8' })
}

test('probe:两者都在 → 选 bun', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}` })
  assert.match(r.stdout, /PICKED=bun/); assert.doesNotMatch(r.stdout, /PICKED=node/)
})
test('probe:仅 node → 落到 node', () => {
  assert.match(runWrap({ path: `${fakeNodeOnly}:${coreDirs}` }).stdout, /PICKED=node/)
})
test('CC_PLUGIN_RUNTIME 覆盖 probe(优先于 bun)', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CC_PLUGIN_RUNTIME: 'node' } }).stdout, /PICKED=node/)
})
test('CLAUDE_PLUGIN_OPTION_RUNTIME 命中', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: 'node' } }).stdout, /PICKED=node/)
})
test('入口脚本作为实参透传给 runtime', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}` }).stdout, /ARGS=.*on-session-start\.mjs/)
})
test('退出码透传(runtime exit 7 → run-js.sh 7)', () => {
  assert.equal(runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { FAKE_EXIT: '7' } }).status, 7)
})
test('stdin 透传(喂 JSON → runtime 读到)', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}`, input: '{"session_id":"abc"}' }).stdout, /\{"session_id":"abc"\}/)
})
test('无 runtime → exit 0 + stderr 诊断(不阻塞会话)', () => {
  // coreDirs 提供 bash 本体 + cat,但不含 bun/node → run-js.sh 三档 probe 全 miss → exit 0。
  const r = runWrap({ path: `${emptyDir}:${coreDirs}` })
  assert.equal(r.status, 0); assert.match(r.stderr, /no JS runtime/i)
})

// ── NI1 守卫:env 候选须「非空 + command -v 可解析」才采纳,否则落回 probe,绝不 exec "" ──
test('NI1:CLAUDE_PLUGIN_OPTION_RUNTIME 空串 → 落回 probe(bun)', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: '' } })
  assert.equal(r.status, 0); assert.match(r.stdout, /PICKED=bun/)
})
test('NI1:CC_PLUGIN_RUNTIME 空串 → 落回 probe(bun)', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CC_PLUGIN_RUNTIME: '' } }).stdout, /PICKED=bun/)
})
test('NI1:未展开字面量 ${user_config.RUNTIME} → command -v 找不到 → 落回 probe', () => {
  assert.match(runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: '${user_config.RUNTIME}' } }).stdout, /PICKED=bun/)
})
test('NI1:无效值 deno(不在 PATH)→ 落回 probe,不崩', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: 'deno' } })
  assert.equal(r.status, 0); assert.match(r.stdout, /PICKED=bun/)
})

// ── bash 版新特性 ──
test('execfail:present-but-unrunnable 的 bun → 穿透到 node(不崩)', () => {
  const r = runWrap({ path: `${fakeUnrunnableBun}:${coreDirs}` })
  assert.match(r.stdout, /PICKED=node/, 'exec bun 失败应经 execfail 穿透到 node')
  assert.doesNotMatch(r.stdout, /SHOULD-NOT-RUN/, '坏 bun 不应真跑起来')
})
test('entry-guard:无入口实参 → exit 0 + stderr,不开裸 REPL 挂死', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, omitTarget: true, input: '' })
  assert.equal(r.status, 0)
  assert.match(r.stderr, /no entry script given/i)
  assert.doesNotMatch(r.stdout, /PICKED=/, '无入口时不应 exec 任何 runtime')
})
