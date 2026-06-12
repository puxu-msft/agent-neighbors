import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages, moveMessage, atomicWriteJson, readJson, maxId } from '../scripts/lib/store.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('writeMessage 原子写 + listMessages 按 id 升序', () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01B', body: 'two' })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', body: 'one' })
  assert.deepEqual(listMessages(broadcastDir()).map((m) => m.id), ['01A', '01B'])
  assert.ok(existsSync(join(broadcastDir(), '01A.json')))
})
test('listMessages 目录不存在返回 []', () => assert.deepEqual(listMessages(join(broadcastDir(), 'no')), []))
test('大 body 完整写回（无行长上限）', () => {
  const big = 'x'.repeat(20000)
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', body: big })
  assert.equal(listMessages(broadcastDir())[0].body, big)
})
test('moveMessage new→cur，重复返回 false', () => {
  ensureInbox('a')
  writeMessage(inboxNew('a'), inboxTmp('a'), { id: '01A', body: 'hi' })
  assert.equal(moveMessage(inboxNew('a'), inboxCur('a'), '01A'), true)
  assert.equal(listMessages(inboxNew('a')).length, 0)
  assert.equal(listMessages(inboxCur('a')).length, 1)
  assert.equal(moveMessage(inboxNew('a'), inboxCur('a'), '01A'), false)
})
test('atomicWriteJson/readJson 往返；缺/坏返回 null', () => {
  const f = join(broadcastDir(), 'x.json')
  atomicWriteJson(f, { hello: 'world' })
  assert.deepEqual(readJson(f), { hello: 'world' })
  assert.equal(readJson(join(broadcastDir(), 'none.json')), null)
})
test('maxId 取最大文件名 ULID', () => {
  for (const id of ['01A', '01C', '01B']) writeMessage(broadcastDir(), broadcastTmpDir(), { id, body: '' })
  assert.equal(maxId(broadcastDir()), '01C')
  assert.equal(maxId(join(broadcastDir(), 'empty')), null)
})
