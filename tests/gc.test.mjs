import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxCur, inboxTmp, neighborsDir } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages } from '../scripts/lib/store.mjs'
import { writeCursor } from '../scripts/lib/cursor.mjs'
import { gc, gcBroadcast, gcInboxCur } from '../scripts/lib/gc.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
const bmsg = (id) => ({ id, ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })

test('gcBroadcast 删除所有活跃会话已读过的广播，保留未读', () => {
  for (const id of ['01A', '01B', '01C']) writeMessage(broadcastDir(), broadcastTmpDir(), bmsg(id))
  registerActive('amber-fox', 's1'); writeCursor('s1', { broadcast: '01B' })  // 读到 01B
  registerActive('jade-owl', 's2'); writeCursor('s2', { broadcast: '01C' })   // 读到 01C
  gcBroadcast()  // watermark = min(01B,01C) = 01B → 删 01A,01B 留 01C
  assert.deepEqual(listMessages(broadcastDir()).map((m) => m.id), ['01C'])
})
test('gcBroadcast 任一活跃会话游标为 null 则不删', () => {
  for (const id of ['01A', '01B']) writeMessage(broadcastDir(), broadcastTmpDir(), bmsg(id))
  registerActive('amber-fox', 's1'); writeCursor('s1', { broadcast: null })
  gcBroadcast()
  assert.equal(listMessages(broadcastDir()).length, 2)
})
test('gcBroadcast 无活跃会话则不删', () => {
  for (const id of ['01A']) writeMessage(broadcastDir(), broadcastTmpDir(), bmsg(id))
  gcBroadcast()
  assert.equal(listMessages(broadcastDir()).length, 1)
})
test('gcInboxCur 删除超过保留期的已读私信，保留新近的', () => {
  ensureInbox('amber-fox')
  writeMessage(inboxCur('amber-fox'), inboxTmp('amber-fox'), { id: '01OLD', ts: 't', from: 'y', to: 'amber-fox', body: 'old', reply_to: null })
  writeMessage(inboxCur('amber-fox'), inboxTmp('amber-fox'), { id: '01NEW', ts: 't', from: 'y', to: 'amber-fox', body: 'new', reply_to: null })
  const now = 1_000_000_000_000
  const old = (now - 10 * 24 * 3600 * 1000) / 1000   // 10 天前（秒）
  utimesSync(join(inboxCur('amber-fox'), '01OLD.json'), old, old)
  utimesSync(join(inboxCur('amber-fox'), '01NEW.json'), now / 1000, now / 1000)
  gcInboxCur(now, 7 * 24 * 3600 * 1000)  // 保留 7 天
  assert.deepEqual(listMessages(inboxCur('amber-fox')).map((m) => m.id), ['01NEW'])
})
test('gc() 编排器：执行广播+cur GC 且永不抛出', () => {
  for (const id of ['01A', '01B']) writeMessage(broadcastDir(), broadcastTmpDir(), bmsg(id))
  registerActive('amber-fox', 's1'); writeCursor('s1', { broadcast: '01B' })
  assert.doesNotThrow(() => gc(1_000_000_000_000))
  assert.equal(listMessages(broadcastDir()).length, 0) // 01A,01B 都已读 → 清空
})
test('gcInboxCur 跳过非法别名目录，不崩溃', () => {
  // 构造一个非法别名目录（含 assertAlias 拒绝的字符），gcInboxCur 应跳过它
  mkdirSync(join(neighborsDir(), 'inbox', 'Bad!Alias', 'cur'), { recursive: true })
  assert.doesNotThrow(() => gcInboxCur(1_000_000_000_000, 1000))
})
