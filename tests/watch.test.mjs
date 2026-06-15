import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage } from '../scripts/lib/store.mjs'
import { hasUnread } from '../scripts/lib/deliver.mjs'
import { runWatcher, watcherLive, writeWatchPid, clearWatchPid, shouldNudge } from '../scripts/lib/watch.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs(); ensureInbox('amber-fox')
})
const msg = (id, from, to, body) => ({ id, ts: 't', from, to, body, reply_to: null })

test('hasUnread：私信 new 有他人消息 → true，空 → false', () => {
  assert.equal(hasUnread('s1', 'amber-fox'), false)
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), msg('01C', 'jade-owl', 'amber-fox', 'hi'))
  assert.equal(hasUnread('s1', 'amber-fox'), true)
})
test('hasUnread：广播仅他人且 id>游标算未读，自己发的不算', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01B', 'amber-fox', 'broadcast', '自己'))
  assert.equal(hasUnread('s1', 'amber-fox'), false)
  writeMessage(broadcastDir(), broadcastTmpDir(), msg('01A', 'jade-owl', 'broadcast', 'hi'))
  assert.equal(hasUnread('s1', 'amber-fox'), true)
})
test('watcherLive：自身 pid→存活；死 pid→否；clear 后→否', () => {
  assert.equal(watcherLive('s1'), false)
  writeWatchPid('s1', process.pid)
  assert.equal(watcherLive('s1'), true)
  writeWatchPid('s1', 2 ** 30) // 极不可能存在的 pid
  assert.equal(watcherLive('s1'), false)
  writeWatchPid('s1', process.pid); clearWatchPid('s1')
  assert.equal(watcherLive('s1'), false)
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
test('shouldNudge：首次 true，紧接着 false（节流）', () => {
  assert.equal(shouldNudge('s1', 60000), true)
  assert.equal(shouldNudge('s1', 60000), false)
})
