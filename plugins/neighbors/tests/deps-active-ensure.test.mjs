import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync, existsSync, readFileSync, openSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { ensureDepsInstalled } from '../mcp/_ensure-deps-core.mjs'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

// 主动确保者范式的行为测试（修复「被动等待哨兵 28s 超时→MCP 硬失败、会话内零前进」竞态硬伤）。
// 核心 ensureDepsInstalled 用注入式 install 替身，避免单测跑真 npm ci。

const PLUGIN_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..') // tests/ 上一级 = plugins/neighbors
const BOOTSTRAP = join(PLUGIN_ROOT, 'mcp', '_bootstrap.mjs')

function tmp(prefix) { return realpathSync(mkdtempSync(join(tmpdir(), prefix))) }
// 临时插件根：带可控 lockfile（决定哨兵键），不污染真插件。
function fakePluginRoot(lock = '{"lock":1}') {
  const root = tmp('pluginroot-')
  writeFileSync(join(root, 'package.json'), '{"name":"x"}')
  writeFileSync(join(root, 'package-lock.json'), lock)
  return root
}

// ──────── ensureDepsInstalled：缺依赖 → 主动装（注入替身，不跑真 npm） ────────
test('缺哨兵 → 持锁主动安装、写哨兵、返回 installed', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    let called = 0
    const install = (d) => { called++; mkdirSync(join(d, 'node_modules'), { recursive: true }) }
    const r = await ensureDepsInstalled({ pluginRoot: root, data, install })
    assert.equal(r, 'installed')
    assert.equal(called, 1, 'install 应被调用一次')
    assert.ok(existsSync(join(data, sentinelName(depsKey(root)))), '成功后写当前 lockfile 键的哨兵')
    assert.ok(existsSync(join(data, 'node_modules')), 'node_modules 应已建')
    assert.equal(existsSync(join(data, '.deps.lock')), false, '退出前删锁')
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

test('哨兵已在 → ready：O(1) no-op，绝不调 install / 不建 node_modules', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    writeFileSync(join(data, sentinelName(depsKey(root))), '2026-01-01')
    let called = 0
    const r = await ensureDepsInstalled({ pluginRoot: root, data, install: () => { called++ } })
    assert.equal(r, 'ready')
    assert.equal(called, 0)
    assert.equal(existsSync(join(data, 'node_modules')), false)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

test('无 data（本地 dev）→ skipped，不装', async () => {
  const root = fakePluginRoot()
  try {
    let called = 0
    const r = await ensureDepsInstalled({ pluginRoot: root, data: '', install: () => { called++ } })
    assert.equal(r, 'skipped'); assert.equal(called, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('无 lockfile → skipped（无从校验，降级不阻塞）', async () => {
  const root = tmp('pluginroot-'); const data = tmp('plugindata-') // 无 package-lock.json
  try {
    const r = await ensureDepsInstalled({ pluginRoot: root, data, install: () => {} })
    assert.equal(r, 'skipped')
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

test('install 抛错 → failed：清半成品 node_modules、不写哨兵、删锁', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    const install = (d) => { mkdirSync(join(d, 'node_modules'), { recursive: true }); throw new Error('boom') }
    const r = await ensureDepsInstalled({ pluginRoot: root, data, install })
    assert.equal(r, 'failed')
    assert.equal(existsSync(join(data, sentinelName(depsKey(root)))), false, '失败绝不写哨兵')
    assert.equal(existsSync(join(data, 'node_modules')), false, '失败清半成品 node_modules')
    assert.equal(existsSync(join(data, '.deps.lock')), false, '失败仍删锁')
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

test('锁被活进程持有且无哨兵 → 等锁超时返回 timeout（不崩、不误装）', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    mkdirSync(data, { recursive: true })
    // 预置锁：写本测试进程 pid（必活）→ tryLock 视为非陈旧、不接管。
    const fd = openSync(join(data, '.deps.lock'), 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd)
    let called = 0
    const r = await ensureDepsInstalled({ pluginRoot: root, data, waitDeadlineMs: 300, install: () => { called++ } })
    assert.equal(r, 'timeout')
    assert.equal(called, 0, '抢不到锁绝不安装')
    assert.ok(existsSync(join(data, '.deps.lock')), '不删他人活锁')
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

test('等锁期间他人写出哨兵 → 返回 waited（就绪），不自己装', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    mkdirSync(data, { recursive: true })
    const fd = openSync(join(data, '.deps.lock'), 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd)
    // 100ms 后由「他人」写哨兵。
    setTimeout(() => writeFileSync(join(data, sentinelName(depsKey(root))), 'by-other'), 100)
    let called = 0
    const r = await ensureDepsInstalled({ pluginRoot: root, data, waitDeadlineMs: 3000, install: () => { called++ } })
    assert.equal(r, 'waited')
    assert.equal(called, 0)
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})

// self-heal 链的确定性核心（直验复审 HIGH/MEDIUM 关注的「持锁者被杀→死 pid 残锁→下一进程接管装完」，
// 不靠真 npm 的不确定时序）：预置一把死 pid 残锁（模拟持锁者 npm ci 中途被 SIGTERM、rmSync(LOCK) 没跑到），
// 后继进程应凭 !pidAlive 接管、装完、写哨兵——这正是「无需人工介入、最终确定性自愈」的承重断言。
test('死 pid 残锁（持锁者被杀残留）→ 后继进程接管、安装、写哨兵（self-heal）', async () => {
  const root = fakePluginRoot(); const data = tmp('plugindata-')
  try {
    mkdirSync(data, { recursive: true })
    // 取一个确定已死的 pid：fork 一个瞬时子进程拿到它的 pid，待其退出后该 pid 即死（不复用窗口足够）。
    const deadPid = Number(execFileSync('node', ['--input-type=module', '-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).trim())
    const fd = openSync(join(data, '.deps.lock'), 'wx'); writeFileSync(fd, String(deadPid)); closeSync(fd)
    assert.equal(pidIsDead(deadPid), true, '前置：该 pid 确已死')
    let called = 0
    const install = (d) => { called++; mkdirSync(join(d, 'node_modules'), { recursive: true }) }
    const r = await ensureDepsInstalled({ pluginRoot: root, data, waitDeadlineMs: 2000, install })
    assert.equal(r, 'installed', '死锁被接管后本进程持锁装成功')
    assert.equal(called, 1)
    assert.ok(existsSync(join(data, sentinelName(depsKey(root)))), '接管后写哨兵 → 自愈完成')
    assert.equal(existsSync(join(data, '.deps.lock')), false, '退出前删锁')
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true }) }
})
function pidIsDead(pid) { try { process.kill(pid, 0); return false } catch (e) { return e.code !== 'EPERM' } }

// ──────── _bootstrap.ensureDepsReady：fast-path（子进程隔离 CLAUDE_PLUGIN_DATA） ────────
function ensureReadyWith(envOverrides) {
  const code = `import(${JSON.stringify(pathToFileURL(BOOTSTRAP).href)}).then(m=>m.ensureDepsReady()).then(v=>process.stdout.write(String(v)))`
  const env = { ...process.env }
  delete env.CLAUDE_PLUGIN_DATA
  Object.assign(env, envOverrides)
  return execFileSync('node', ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 15000 }).trim()
}
test('ensureDepsReady：无 CLAUDE_PLUGIN_DATA（dev）→ true（秒放行）', () => {
  assert.equal(ensureReadyWith({}), 'true')
})
test('ensureDepsReady：CLAUDE_PLUGIN_DATA 设且哨兵在 → true（秒启，不触发安装）', () => {
  const data = tmp('plugindata-')
  try {
    writeFileSync(join(data, sentinelName(depsKey(PLUGIN_ROOT))), '2026-01-01')
    assert.equal(ensureReadyWith({ CLAUDE_PLUGIN_DATA: data }), 'true')
    assert.equal(existsSync(join(data, 'node_modules')), false, '哨兵在 → 不应触发真 npm ci')
  } finally { rmSync(data, { recursive: true, force: true }) }
})
