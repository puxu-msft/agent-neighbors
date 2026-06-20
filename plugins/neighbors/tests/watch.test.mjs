import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchPidFile, watchDir } from '../lib/paths.mjs'
import { hasUnread } from '../lib/deliver.mjs'
import { runWatcher, watcherLive, claimWatchPid, clearWatchPid, shouldNudge } from '../lib/watch.mjs'
import { writeWait } from '../lib/waits.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：inbox/broadcast 播种经 MessageStore.publish，唤醒判定经 deliver/watch 端口。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
// 注：watcherLive/claimWatchPid/shouldNudge 仍走 FS pidfile（§11 机器作用域本地单例），不经 redis。
const NS = 'test-watch'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const pubB = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
// 信箱按 sid keyed（§2.1）：首参为收件会话 sid（本组会话 sid='s1'）。
const pubInbox = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)
// Redis 无 fs.watch 事件源：runWatcher 的唤醒走轮询兜底（poll backbone）。用小 orphanCheckMs 让轮询
// 及时复查谓词（等价于 FS 下的 fs.watch 事件触发），不改变"新消息到达即唤醒、非 timeout"的语义。
const POLL_MS = 50

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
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
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })
// wake:true 私信——channel-centric A1 下唯有 wake:true 私信触发 idle 唤醒（hasUnread/runWatcher）；
// wake:false 由钩子活动时投递、不 idle 唤醒。
const wpm = (id, from, to, body) => ({ ...msg(id, from, to, body), wake: true })

t('hasUnread：wake:true 私信 new 有他人消息 → true，空 → false', async () => {
  assert.equal(await hasUnread('s1', 'amber-fox'), false)
  await pubInbox('s1', wpm('01C', 'jade-owl', 'amber-fox', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
t('hasUnread：wake:false 私信不 idle 唤醒（归钩子）', async () => {
  await pubInbox('s1', msg('01D', 'jade-owl', 'amber-fox', 'fyi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false)
})
t('hasUnread：无 wake 标记的广播不触发唤醒（避免惊群）', async () => {
  await pubB(msg('01A', 'jade-owl', 'broadcast', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false) // 广播默认不 idle 唤醒
})
t('hasUnread：标 wake:true 的广播他人 id>游标算未读，自己发的不算', async () => {
  const wmsg = (id, from) => ({ ...msg(id, from, 'broadcast', 'hi'), wake: true })
  await pubB(wmsg('01B', 'amber-fox'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false) // 自己发的不算
  await pubB(wmsg('01A', 'jade-owl'))
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
t('watcherLive：自身 pid→存活；死 pid→否；clear 后→否', () => {
  assert.equal(watcherLive('s1'), false)
  claimWatchPid('s1', process.pid)
  assert.equal(watcherLive('s1'), true)
  clearWatchPid('s1')
  assert.equal(watcherLive('s1'), false)
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s1'), String(2 ** 30)) // 死 pid
  assert.equal(watcherLive('s1'), false)
})
t('claimWatchPid：空→认领；存活持有者→认输；死持有者→夺取', () => {
  assert.equal(claimWatchPid('s2', process.pid), true)   // 空 → 成功
  assert.equal(watcherLive('s2'), true)
  assert.equal(claimWatchPid('s2', process.pid), false)  // 存活持有者 → 认输
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s3'), String(2 ** 30))     // 死持有者占位
  assert.equal(claimWatchPid('s3', process.pid), true)   // → 夺取
  assert.equal(watcherLive('s3'), true)
})
t('runWatcher：已有未读（wake:true 私信）→ 立即 preexisting', async () => {
  await pubInbox('s1', wpm('01C', 'jade-owl', 'amber-fox', 'hi'))
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 1000 })
  assert.equal(r.why, 'preexisting')
})
t('runWatcher：空 → 新 wake:true 私信到达 → 轮询触发（非 timeout）', async () => {
  // Redis 无 fs.watch：用小 orphanCheckMs 让 poll backbone 及时复查（等价 FS 的事件触发）。
  const p = runWatcher('s1', 'amber-fox', { timeoutMs: 3000, orphanCheckMs: POLL_MS })
  setTimeout(() => pubInbox('s1', wpm('01C', 'jade-owl', 'amber-fox', 'hi')), 60)
  const r = await p
  assert.notEqual(r.why, 'timeout')
})
t('runWatcher：无消息 → timeout 兜底', async () => {
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 150 })
  assert.equal(r.why, 'timeout')
})
t('runWatcher：父会话不在注册表 → orphan-guard 自终止（session-gone）', async () => {
  const cfg = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-'))) // 空配置目录 → 无活跃会话 → sessionOnline 假
  const prev = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = cfg
  try {
    const r = await runWatcher('s-dead', 'amber-fox', { timeoutMs: 5000, orphanCheckMs: 60 }) // 连续 2 拍≈120ms < timeout
    assert.equal(r.why, 'session-gone')
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prev
  }
})
t('shouldNudge：首次 true，紧接着 false（节流）', () => {
  assert.equal(shouldNudge('s1', 60000), true)
  assert.equal(shouldNudge('s1', 60000), false)
})

// ── 复合谓词（waitDeps）：hook 模式 idle-rewake 把 .waits 的 reply/lock-free 纳入唤醒 ──
const lw = (over = {}) => ({ id: 'lock-x', kind: 'lock-free', resource: 'src/a', deadline: 9e15, ...over })

t('runWatcher + waitDeps：已满足 lock-free wait → 立即 preexisting（无消息也唤醒）', async () => {
  await writeWait('s1', lw())
  const deps = { lockFree: async () => true, hasReply: async () => false, hasFromAfter: async () => false }
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 1000, waitDeps: deps })
  assert.equal(r.why, 'preexisting')
})

t('runWatcher + waitDeps：无未读且 wait 未满足 → timeout（不误唤醒）', async () => {
  await writeWait('s1', lw())
  const deps = { lockFree: async () => false, hasReply: async () => false, hasFromAfter: async () => false }
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 150, waitDeps: deps })
  assert.equal(r.why, 'timeout')
})

t('runWatcher + waitDeps：lock-free 过期 → preexisting（需提示 timeout，仍唤醒）', async () => {
  await writeWait('s1', lw({ deadline: 1 }))
  const deps = { lockFree: async () => false, hasReply: async () => false, hasFromAfter: async () => false }
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 1000, waitDeps: deps })
  assert.equal(r.why, 'preexisting')
})
