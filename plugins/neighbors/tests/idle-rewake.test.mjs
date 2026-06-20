// idle-rewake.mjs（hook 武装的 ambient idle 唤醒）退出码契约：
//   真有未读 → exit 2（触发 asyncRewake 唤醒）；超时/禁用/agent 模式/重复武装 → exit 0（不唤醒）。
// 以子进程整体跑启动器（含 stdin 解析 + claimWatchPid 信号清理），feed {"session_id":...} 验出口码。
//
// 阶段1 Redis 单后端：未读播种经 MessageStore.publish；self/alias 经 redis KV；子进程继承父 env
//   （STORAGE_BACKEND=redis + namespace 已 export 进 process.env，子进程不走 _setup.mjs 预加载故须显式 export）。
//   .waits/channelmark/PID 注册表仍走 FS（子进程经 NEIGHBORS_PROJECT_DIR/CLAUDE_CONFIG_DIR 继承同目录）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { channelLiveFile, watchPidFile } from '../lib/paths.mjs'
import { claimWatchPid, watcherLive } from '../lib/watch.mjs'
import { writeWait, readWaits, drainResolved } from '../lib/waits.mjs'
import { writeChannelLive } from '../lib/channelmark.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'idle-rewake.mjs')
const ALIAS = 'amber-fox'
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

const NS = 'test-idle-rewake'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 信箱按 sid keyed（§2.1）：seed 到收件会话自己的 sid 信箱（与脚本 hasUnread(sid,...) 读取一致）。
const seedUnread = (sid, id, from = 'jade-owl') => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, msg(id, from, ALIAS, 'hi'))

let projectDir, configDir
beforeEach(async () => {
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.NEIGHBORS_PROJECT_DIR = projectDir
  process.env.CLAUDE_CONFIG_DIR = configDir
  // 子进程继承父 env：显式 export redis 后端 + namespace（_setup.mjs 仅在父预加载里设默认，子进程不走预加载）。
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

// 以子进程运行启动器：返回 exit code。env 透传当前 NEIGHBORS_PROJECT_DIR/CLAUDE_CONFIG_DIR +
// redis 后端/namespace（均在 process.env 上）+ 可叠加 extraEnv。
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

t('有未读 → exit 2（触发 asyncRewake 唤醒）', async () => {
  await registerActive(ALIAS, 's-unread') // 活跃会话 + .self（alias 可解析）
  await seedUnread('s-unread', '01C')
  const code = await runRewake('s-unread', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 2)
})

// ── 复合谓词端到端（验证 idle-rewake 真传了 {lockFree,hasReply,hasFromAfter} dep，而非仅单元 mock）──
t('lock-free wait 满足（无冲突锁）→ exit 2（无消息也唤醒，证明 lockFree dep 接线）', async () => {
  await registerActive(ALIAS, 's-lock')
  await writeWait('s-lock', { id: 'lock-x', kind: 'lock-free', resource: 'src/x', deadline: 9e15 })
  const code = await runRewake('s-lock', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '2' })
  assert.equal(code, 2)
})

t('channel 存活 + 有 lock-wait → 不让位（§2e override）：lock-free 满足 → exit 2', async () => {
  await registerActive(ALIAS, 's-lockchan')
  writeChannelLive('s-lockchan', 'channel') // 标记新鲜：无 lock-wait 时本应让位 exit 0
  await writeWait('s-lockchan', { id: 'lock-x', kind: 'lock-free', resource: 'src/x', deadline: 9e15 })
  const code = await runRewake('s-lockchan', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '2' })
  assert.equal(code, 2, 'hasLockWait override：channel 永不投递 lock-free，必须自盯')
})

t('reply wait 过期 → exit 2 且 settleWaits 删 wait + 写 .resolved(timeout)（端到端真 deps）', async () => {
  await registerActive(ALIAS, 's-replyto')
  await writeWait('s-replyto', { id: 'reply-x', kind: 'reply', reqId: '01ABC', deadline: 1 }) // 已过期
  const code = await runRewake('s-replyto', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '2' })
  assert.equal(code, 2, 'reply 超时也唤醒')
  assert.deepEqual(await readWaits('s-replyto'), [], 'settle 删了过期 wait')
  assert.equal((await drainResolved('s-replyto'))[0]?.outcome, 'timeout', 'settle 写了 reply timeout 标记')
})

t('无消息 + 短超时 → exit 0（不唤醒）', async () => {
  await registerActive(ALIAS, 's-idle')
  const code = await runRewake('s-idle', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0)
})

t('禁用（IDLE_WATCH=0）→ 立即 exit 0', async () => {
  await registerActive(ALIAS, 's-off')
  await seedUnread('s-off', '01D') // 即便有未读，禁用也不唤醒
  const code = await runRewake('s-off', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH: '0' })
  assert.equal(code, 0)
})

t('agent 模式 → 立即 exit 0（不监听，让旧版 watcher-run 接管）', async () => {
  await registerActive(ALIAS, 's-agent')
  await seedUnread('s-agent', '01E')
  const code = await runRewake('s-agent', { CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE: 'agent' })
  assert.equal(code, 0)
})

t('重复武装：pidfile 已被存活进程认领 → 立即 exit 0（单例去重）', async () => {
  await registerActive(ALIAS, 's-dup')
  await seedUnread('s-dup', '01F')
  assert.equal(claimWatchPid('s-dup', process.pid), true) // 本测试进程（存活）预占 pidfile
  const code = await runRewake('s-dup', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0) // 认输：不重复监听、不重唤醒（即便有未读）
  assert.equal(watcherLive('s-dup'), true) // 原 pidfile（本进程持有）未被子进程清理
})

// Step 1 wake de-dup：channel server 存活标记新鲜 → idle-rewake 让位（立即 exit 0，不武装、不夺 pidfile）。
t('channel 存活标记新鲜 → 让位：立即 exit 0 且不武装（pidfile 未创建）', async () => {
  await registerActive(ALIAS, 's-chan')
  await seedUnread('s-chan', '02A') // 即便有未读，让位也不唤醒
  writeChannelLive('s-chan') // channel server operational
  const code = await runRewake('s-chan', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0, '让位 → 不唤醒（exit 0）')
  assert.equal(existsSync(watchPidFile('s-chan')), false, '让位路径不应武装 watcher（pidfile 未创建）')
})

t('channel 标记陈旧（越过 TTL）→ 不让位：照常武装，有未读 → exit 2', async () => {
  await registerActive(ALIAS, 's-stale')
  await seedUnread('s-stale', '02B')
  writeChannelLive('s-stale')
  const past = (Date.now() - 90_000) / 1000 // now-90s，越过 60s TTL
  utimesSync(channelLiveFile('s-stale'), past, past)
  const code = await runRewake('s-stale', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 2, '标记陈旧应视同无 channel，照常监听并对未读唤醒')
})

t('无标记 → 行为如旧：无消息 + 短超时 → exit 0', async () => {
  await registerActive(ALIAS, 's-nomark')
  const code = await runRewake('s-nomark', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0)
})

t('DELIVERY_MODE=hooks 强制不让位：标记新鲜也照常武装，有未读 → exit 2', async () => {
  await registerActive(ALIAS, 's-forcehooks')
  await seedUnread('s-forcehooks', '02C')
  writeChannelLive('s-forcehooks') // 标记新鲜，但 hooks 模式忽略它
  const code = await runRewake('s-forcehooks', {
    CLAUDE_PLUGIN_OPTION_DELIVERY_MODE: 'hooks',
    CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1',
  })
  assert.equal(code, 2, 'hooks 模式不让位，对未读照常唤醒')
})
