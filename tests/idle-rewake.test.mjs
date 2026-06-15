// idle-rewake.mjs（hook 武装的 ambient idle 唤醒）退出码契约：
//   真有未读 → exit 2（触发 asyncRewake 唤醒）；超时/禁用/agent 模式/重复武装 → exit 0（不唤醒）。
// 以子进程整体跑启动器（含 stdin 解析 + claimWatchPid 信号清理），feed {"session_id":...} 验出口码。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { claimWatchPid, watcherLive } from '../common/lib/watch.mjs'
import { registerActive } from './helpers.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'neighbors', 'scripts', 'idle-rewake.mjs')
const ALIAS = 'amber-fox'
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

let projectDir, configDir
beforeEach(() => {
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = projectDir
  process.env.CLAUDE_CONFIG_DIR = configDir
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox(ALIAS)
})

// 以子进程运行启动器：返回 exit code。env 透传当前 NEIGHBORS_PROJECT_DIR/CLAUDE_CONFIG_DIR + 可叠加 extraEnv。
function runRewake(sid, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, ...extraEnv }, stdio: ['pipe', 'ignore', 'inherit'],
    })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child 超时未退出')) }, 10000)
    child.on('error', reject)
    child.on('exit', (code) => { clearTimeout(timer); resolve(code) })
    child.stdin.end(JSON.stringify({ session_id: sid }))
  })
}

test('有未读 → exit 2（触发 asyncRewake 唤醒）', async () => {
  registerActive(ALIAS, 's-unread') // 活跃会话 + .self（alias 可解析）
  writeMessage(inboxNew(ALIAS), inboxTmp(ALIAS), msg('01C', 'jade-owl', ALIAS, 'hi'))
  const code = await runRewake('s-unread', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 2)
})

test('无消息 + 短超时 → exit 0（不唤醒）', async () => {
  registerActive(ALIAS, 's-idle')
  const code = await runRewake('s-idle', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0)
})

test('禁用（IDLE_WATCH=0）→ 立即 exit 0', async () => {
  registerActive(ALIAS, 's-off')
  writeMessage(inboxNew(ALIAS), inboxTmp(ALIAS), msg('01D', 'jade-owl', ALIAS, 'hi')) // 即便有未读，禁用也不唤醒
  const code = await runRewake('s-off', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' })
  assert.equal(code, 0)
})

test('agent 模式 → 立即 exit 0（不监听，让旧版 watcher-run 接管）', async () => {
  registerActive(ALIAS, 's-agent')
  writeMessage(inboxNew(ALIAS), inboxTmp(ALIAS), msg('01E', 'jade-owl', ALIAS, 'hi'))
  const code = await runRewake('s-agent', { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' })
  assert.equal(code, 0)
})

test('重复武装：pidfile 已被存活进程认领 → 立即 exit 0（单例去重）', async () => {
  registerActive(ALIAS, 's-dup')
  writeMessage(inboxNew(ALIAS), inboxTmp(ALIAS), msg('01F', 'jade-owl', ALIAS, 'hi'))
  assert.equal(claimWatchPid('s-dup', process.pid), true) // 本测试进程（存活）预占 pidfile
  const code = await runRewake('s-dup', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0) // 认输：不重复监听、不重唤醒（即便有未读）
  assert.equal(watcherLive('s-dup'), true) // 原 pidfile（本进程持有）未被子进程清理
})
