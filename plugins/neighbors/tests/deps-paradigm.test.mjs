import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

// C′ 运行时依赖范式的行为测试（取代旧 bundle/镜像 freshness——派生物已不再提交）。
// 验依赖范式的承重件:哨兵键派生、_deps shim 解析、bootstrap 就绪判定、ensure-deps no-op 守卫。

const PLUGIN_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..') // tests/ 的上一级 = plugins/neighbors
const BOOTSTRAP = join(PLUGIN_ROOT, 'mcp', '_bootstrap.mjs')
const ENSURE_DEPS = join(PLUGIN_ROOT, 'scripts', 'ensure-deps.mjs')

// ──────── depskey：哨兵键单一来源 ────────
test('depsKey 由 package-lock.json 内容确定性派生（sha256 前16 hex）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depskey-')))
  try {
    writeFileSync(join(dir, 'package-lock.json'), '{"x":1}')
    assert.equal(depsKey(dir), createHash('sha256').update('{"x":1}').digest('hex').slice(0, 16))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('depsKey 随 lockfile 变化（升级/改依赖 → 键变 → 触发重装）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depskey-')))
  try {
    writeFileSync(join(dir, 'package-lock.json'), '{"x":1}'); const k1 = depsKey(dir)
    writeFileSync(join(dir, 'package-lock.json'), '{"x":2}'); assert.notEqual(depsKey(dir), k1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('depsKey 无 lockfile 返回 null（调用方据此降级，不阻塞）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'depskey-')))
  try { assert.equal(depsKey(dir), null) } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('sentinelName 形如 .deps@<key>', () => {
  assert.equal(sentinelName('abc123'), '.deps@abc123')
})

// ──────── _deps shim：命门——裸 ESM import 不走 NODE_PATH，必须经 createRequire+fileURL 动态 import ────────
test('_deps shim 解析出 McpServer/StdioServerTransport/z（运行时依赖范式地基）', async () => {
  const deps = await import('../mcp/_deps.mjs')
  assert.equal(typeof deps.McpServer, 'function')
  assert.equal(typeof deps.StdioServerTransport, 'function')
  assert.equal(typeof deps.z?.string, 'function')
})

// ──────── bootstrap.depsReady 三态（子进程隔离 CLAUDE_PLUGIN_DATA：本测试进程环境不可控） ────────
function depsReadyWith(envOverrides) {
  const code = `import(${JSON.stringify(pathToFileURL(BOOTSTRAP).href)}).then(m=>process.stdout.write(String(m.depsReady())))`
  const env = { ...process.env }
  delete env.CLAUDE_PLUGIN_DATA
  Object.assign(env, envOverrides)
  return execFileSync('node', ['--input-type=module', '-e', code], { env, encoding: 'utf8' }).trim()
}
test('depsReady：无 CLAUDE_PLUGIN_DATA（本地 dev）→ true（依赖在仓库 node_modules）', () => {
  assert.equal(depsReadyWith({}), 'true')
})
test('depsReady：CLAUDE_PLUGIN_DATA 设但无哨兵 → false（冷装未完成，bootstrap 应等待）', () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'plugindata-')))
  try { assert.equal(depsReadyWith({ CLAUDE_PLUGIN_DATA: data }), 'false') }
  finally { rmSync(data, { recursive: true, force: true }) }
})
test('depsReady：CLAUDE_PLUGIN_DATA 设且对应哨兵在 → true（ensure-deps 已装好）', () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'plugindata-')))
  try {
    const key = depsKey(PLUGIN_ROOT) // 真插件 lockfile 的键
    assert.ok(key, '插件应有 package-lock.json')
    writeFileSync(join(data, sentinelName(key)), '2026-01-01')
    assert.equal(depsReadyWith({ CLAUDE_PLUGIN_DATA: data }), 'true')
  } finally { rmSync(data, { recursive: true, force: true }) }
})

// ──────── ensure-deps no-op 守卫（不触发真 npm ci） ────────
test('ensure-deps：无 CLAUDE_PLUGIN_DATA（dev）→ 立即 exit 0，不装依赖', () => {
  const env = { ...process.env }; delete env.CLAUDE_PLUGIN_DATA
  // 不抛 = exit 0；execFileSync 在非零退出时抛。
  assert.doesNotThrow(() => execFileSync(process.execPath, [ENSURE_DEPS], { env, encoding: 'utf8', timeout: 10000 }))
})
test('ensure-deps：哨兵已在 → O(1) no-op exit 0（不跑 npm ci，不建 node_modules）', () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'plugindata-')))
  try {
    const key = depsKey(PLUGIN_ROOT)
    writeFileSync(join(data, sentinelName(key)), '2026-01-01') // 预置哨兵
    const env = { ...process.env, CLAUDE_PLUGIN_DATA: data }
    assert.doesNotThrow(() => execFileSync(process.execPath, [ENSURE_DEPS], { env, encoding: 'utf8', timeout: 10000 }))
    assert.equal(existsSync(join(data, 'node_modules')), false, '哨兵在 → 提前返回，绝不建 node_modules')
  } finally { rmSync(data, { recursive: true, force: true }) }
})
