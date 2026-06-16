import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../common/lib/paths.mjs'
import { writeMessage, listMessages, moveMessage, atomicWriteJson, readJson, maxId, shortRef, renameWithRetry } from '../common/lib/store.mjs'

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
test('shortRef 取末 6 位（短 id 原样，空→空串）', () => {
  assert.equal(shortRef('01HXYZABCDEF234567'), '234567')
  assert.equal(shortRef('01A'), '01A')
  assert.equal(shortRef(''), '')
  assert.equal(shortRef(null), '')
  assert.equal(shortRef(undefined), '')
})
test('moveMessage 拒绝含路径穿越的 id（返回 false，不动文件系统）', () => {
  assert.equal(moveMessage(broadcastDir(), join(broadcastDir(), 'cur'), '../evil'), false)
  assert.equal(moveMessage(broadcastDir(), join(broadcastDir(), 'cur'), 'a/b'), false)
  assert.equal(moveMessage(broadcastDir(), join(broadcastDir(), 'cur'), 123), false)
})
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
test('writeMessage 自建目标/临时目录（无需预建）', () => {
  const d = join(broadcastDir(), 'sub') // 故意用未创建的子目录
  const t = join(d, '.tmp')
  writeMessage(d, t, { id: '01A', body: 'x' })
  assert.deepEqual(listMessages(d).map((m) => m.id), ['01A'])
})
test('atomicWriteJson 自建父目录', () => {
  const f = join(broadcastDir(), 'deep', 'x.json')
  atomicWriteJson(f, { ok: 1 })
  assert.deepEqual(readJson(f), { ok: 1 })
})
test('moveMessage 自建目标目录（私信去重载荷性）', () => {
  const from = join(broadcastDir(), 'mNew'); const to = join(broadcastDir(), 'mCur')
  writeMessage(from, join(from, '.tmp'), { id: '01A', body: 'x' })
  assert.equal(moveMessage(from, to, '01A'), true) // to 不存在也应自建并成功
  assert.equal(listMessages(from).length, 0)
  assert.equal(listMessages(to).length, 1)
})
test('renameWithRetry：正常重命名成功（POSIX 首次即成）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-rwr-')))
  const tmp = join(dir, 'a.tmp'); const dst = join(dir, 'a.json')
  writeFileSync(tmp, '{"x":1}')
  renameWithRetry(tmp, dst)
  assert.equal(readFileSync(dst, 'utf8'), '{"x":1}')
})
test('renameWithRetry：非瞬时错误（ENOENT 源）立即抛、不重试', () => {
  assert.throws(() => renameWithRetry(join(tmpdir(), 'nb-nope-src'), join(tmpdir(), 'nb-nope-dst')), /ENOENT/)
})
test('atomicWriteJson 走 renameWithRetry 仍原子落盘', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-aw-')))
  const f = join(dir, 'k.json')
  atomicWriteJson(f, { a: 1 })
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { a: 1 })
})
test('atomicWriteJson rename 抛错时清理 tmp（不泄漏，jade-vole）', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nb-leak-')))
  const target = join(dir, 'isdir')
  mkdirSync(target) // 目标是目录 → rename(file→dir) 抛 EISDIR（非重试码，立即抛）
  assert.throws(() => atomicWriteJson(target, { a: 1 }))
  assert.equal(existsSync(`${target}.tmp.${process.pid}`), false, '抛错后 tmp 应被清理')
})
