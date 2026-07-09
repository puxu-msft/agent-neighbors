// run.sh 单元测试:runtime 选择逻辑(probe bun→node / 两个 env override / NI1 空值+无效值守卫 /
// 退出码透传 / stdin 透传 / 无 runtime exit 0)。纯 shell 行为,不碰 redis。
//
// 手法:用「假 runtime」脚本(fakebin/bun、fakebin/node)占据 PATH,它们打印 PICKED=<名> ARGS=<入参>、
// 透传 stdin(cat)、按 $FAKE_EXIT 退出——据此判 run.sh 到底 exec 了谁、是否把入口脚本与 stdin/退出码透传。
// 假 runtime 免去对真 bun/node 的依赖,选择逻辑可确定性断言。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const RUN_SH = fileURLToPath(new URL('../scripts/run.sh', import.meta.url))
const TARGET = fileURLToPath(new URL('../scripts/on-session-start.mjs', import.meta.url)) // 只作路径实参,假 runtime 不真跑它

let work, fakeBoth, fakeNodeOnly, emptyDir, coreDirs

function writeFake(dir, name) {
  writeFileSync(join(dir, name), `#!/bin/sh\necho "PICKED=${name} ARGS=$*"\ncat\nexit \${FAKE_EXIT:-0}\n`, { mode: 0o755 })
}

before(() => {
  work = mkdtempSync(join(tmpdir(), 'runsh-'))
  fakeBoth = join(work, 'both'); mkdirSync(fakeBoth); writeFake(fakeBoth, 'bun'); writeFake(fakeBoth, 'node')
  fakeNodeOnly = join(work, 'nodeonly'); mkdirSync(fakeNodeOnly); writeFake(fakeNodeOnly, 'node')
  emptyDir = join(work, 'empty'); mkdirSync(emptyDir)
  coreDirs = '/usr/bin:/bin' // 供假 runtime 用到的 cat 等 coreutils(fakebin 置于其前,假 runtime 优先命中)
})
after(() => { rmSync(work, { recursive: true, force: true }) })

// 跑 `/bin/sh run.sh TARGET`,注入受控 env(PATH/override/FAKE_EXIT),喂 input。绝对路径调 /bin/sh 免受 PATH 覆盖影响。
function runWrap({ path, env = {}, input = '' } = {}) {
  return spawnSync('/bin/sh', [RUN_SH, TARGET], {
    env: { PATH: path, ...env }, input, encoding: 'utf8',
  })
}

test('probe:两者都在 → 选 bun', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}` })
  assert.match(r.stdout, /PICKED=bun/)
  assert.doesNotMatch(r.stdout, /PICKED=node/)
})

test('probe:仅 node → 落到 node', () => {
  const r = runWrap({ path: `${fakeNodeOnly}:${coreDirs}` })
  assert.match(r.stdout, /PICKED=node/)
})

test('CC_PLUGIN_RUNTIME 覆盖 probe(优先于 bun)', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CC_PLUGIN_RUNTIME: 'node' } })
  assert.match(r.stdout, /PICKED=node/)
})

test('CLAUDE_PLUGIN_OPTION_RUNTIME 命中', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: 'node' } })
  assert.match(r.stdout, /PICKED=node/)
})

test('入口脚本作为实参透传给 runtime', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}` })
  assert.match(r.stdout, /ARGS=.*on-session-start\.mjs/)
})

test('退出码透传(runtime exit 7 → run.sh 7)', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { FAKE_EXIT: '7' } })
  assert.equal(r.status, 7)
})

test('stdin 透传(喂 JSON → runtime 读到)', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, input: '{"session_id":"abc"}' })
  assert.match(r.stdout, /\{"session_id":"abc"\}/)
})

test('无 runtime → exit 0 + stderr 诊断(不阻塞会话)', () => {
  const r = runWrap({ path: emptyDir }) // 无 bun/node;run.sh 只用 shell 内建,无需 coreutils
  assert.equal(r.status, 0)
  assert.match(r.stderr, /no JS runtime/i)
})

// ── NI1 守卫:env 候选须「非空 + command -v 可解析」才采纳,否则落回 probe,绝不 exec "" / 未展开字面量 ──

test('NI1:CLAUDE_PLUGIN_OPTION_RUNTIME 空串 → 落回 probe(bun),不 exec ""', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: '' } })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /PICKED=bun/)
})

test('NI1:CC_PLUGIN_RUNTIME 空串 → 落回 probe(bun)', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CC_PLUGIN_RUNTIME: '' } })
  assert.match(r.stdout, /PICKED=bun/)
})

test('NI1:未展开字面量 ${user_config.RUNTIME} → command -v 找不到 → 落回 probe', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: '${user_config.RUNTIME}' } })
  assert.match(r.stdout, /PICKED=bun/)
})

test('NI1:无效值 deno(不在 PATH)→ 落回 probe,不崩', () => {
  const r = runWrap({ path: `${fakeBoth}:${coreDirs}`, env: { CLAUDE_PLUGIN_OPTION_RUNTIME: 'deno' } })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /PICKED=bun/)
})
