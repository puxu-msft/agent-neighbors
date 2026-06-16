import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, watchPidFile, watchDir } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { hasUnread } from '../common/lib/deliver.mjs'
import { runWatcher, watcherLive, claimWatchPid, clearWatchPid, shouldNudge } from '../common/lib/watch.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox('amber-fox')
})
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

test('hasUnread：私信 new 有他人消息 → true，空 → false', async () => {
  assert.equal(await hasUnread('s1', 'amber-fox'), false)
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), true)
})
test('hasUnread：广播默认不触发唤醒（避免惊群）', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  assert.equal(await hasUnread('s1', 'amber-fox'), false) // 默认广播不 idle 唤醒
})
test('hasUnread：BROADCAST_IDLE_WAKE 开启时广播他人 id>游标算未读，自己发的不算', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_IDLE_WAKE = '1'
  try {
    writeMessage(broadcastDir(), broadcastTmpDir(), msg('01B', 'amber-fox', 'broadcast', '自己'))
    assert.equal(await hasUnread('s1', 'amber-fox'), false)
    writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
    assert.equal(await hasUnread('s1', 'amber-fox'), true)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_IDLE_WAKE }
})
test('watcherLive：自身 pid→存活；死 pid→否；clear 后→否', () => {
  assert.equal(watcherLive('s1'), false)
  claimWatchPid('s1', process.pid)
  assert.equal(watcherLive('s1'), true)
  clearWatchPid('s1')
  assert.equal(watcherLive('s1'), false)
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s1'), String(2 ** 30)) // 死 pid
  assert.equal(watcherLive('s1'), false)
})
test('claimWatchPid：空→认领；存活持有者→认输；死持有者→夺取', () => {
  assert.equal(claimWatchPid('s2', process.pid), true)   // 空 → 成功
  assert.equal(watcherLive('s2'), true)
  assert.equal(claimWatchPid('s2', process.pid), false)  // 存活持有者 → 认输
  mkdirSync(watchDir(), { recursive: true })
  writeFileSync(watchPidFile('s3'), String(2 ** 30))     // 死持有者占位
  assert.equal(claimWatchPid('s3', process.pid), true)   // → 夺取
  assert.equal(watcherLive('s3'), true)
})
test('runWatcher：已有未读 → 立即 preexisting', async () => {
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', 'hi'))
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 1000 })
  assert.equal(r.why, 'preexisting')
})
test('runWatcher：空 → 新私信到达 → fs.watch 触发（非 timeout）', async () => {
  const p = runWatcher('s1', 'amber-fox', { timeoutMs: 3000 })
  setTimeout(() => writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', 'hi')), 60)
  const r = await p
  assert.notEqual(r.why, 'timeout')
})
test('runWatcher：无消息 → timeout 兜底', async () => {
  const r = await runWatcher('s1', 'amber-fox', { timeoutMs: 150 })
  assert.equal(r.why, 'timeout')
})
test('runWatcher：父会话不在注册表 → orphan-guard 自终止（session-gone）', async () => {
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
test('shouldNudge：首次 true，紧接着 false（节流）', () => {
  assert.equal(shouldNudge('s1', 60000), true)
  assert.equal(shouldNudge('s1', 60000), false)
})
