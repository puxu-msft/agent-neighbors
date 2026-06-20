// idle-rewake.mjs（hook 武装的 ambient idle 唤醒）退出码契约：
//   真有"应唤醒"未读 → exit 2（触发 asyncRewake 唤醒）；超时/禁用/agent 模式/重复武装 → exit 0（不唤醒）。
// 以子进程整体跑启动器（含 stdin 解析 + claimWatchPid 信号清理），feed {"session_id":...} 验出口码。
//
// channel-centric A1：唤醒归 channel（投一切 wake:true）。idle-rewake 的 hasUnread 仅认 wake:true（广播+私信），
//   作 channel 未生效时的兜底唤醒；wake:false 由钩子活动时投递、不 idle 唤醒。故 seed 用 wake:true。
//   （idle-rewake/waits 整体属 A2 删除范围，本阶段暂留并适配。）
//
// 阶段1 Redis 单后端：未读播种经 MessageStore.publish；self/alias 经 redis KV；子进程继承父 env。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { claimWatchPid, watcherLive } from '../lib/watch.mjs'
import { writeWait, readWaits, drainResolved } from '../lib/waits.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'idle-rewake.mjs')
const ALIAS = 'amber-fox'
// wake:true 私信——channel-centric A1 下唯有 wake:true 触发 idle 唤醒（wake:false 由钩子活动时投递）。
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null, wake: true })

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

t('有未读（wake:true 私信）→ exit 2（触发 asyncRewake 唤醒）', async () => {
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

t('wake:false 私信不触发 idle 唤醒（归钩子活动时投递）→ exit 0', async () => {
  await registerActive(ALIAS, 's-fyi')
  // wake:false 私信：channel-centric 下不 idle 唤醒（钩子活动时投递）。
  await getMessageStore().publish({ kind: 'inbox', sid: 's-fyi', box: 'new' },
    { id: '01FY', ts: 't', from: 'jade-owl', to: ALIAS, body: 'fyi', reply_to: null })
  const code = await runRewake('s-fyi', { CLAUDE_PLUGIN_OPTION_IDLE_WATCH_TIMEOUT: '1' })
  assert.equal(code, 0, 'wake:false 不 idle 唤醒')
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
