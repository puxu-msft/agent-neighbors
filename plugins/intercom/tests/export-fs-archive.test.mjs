// tests/export-fs-archive.test.mjs
// 自包含 fs→归档导出工具的纯函数单测(临时夹具目录,零 redis、零后端依赖)。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildArchive, renderMarkdown, parseArgs } from '../scripts/export-fs-archive.mjs'

let dir
function seedMsg(rel, obj) {
  const full = join(dir, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, JSON.stringify(obj))
}
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'nbarc-'))) })

test('buildArchive:读 broadcast/inbox(new+cur)/status,计数与结构正确、字段保真', () => {
  seedMsg('broadcast/01B2.json', { id: '01B2', ts: 't2', from: 'a', to: 'broadcast', body: 'second', reply_to: null })
  seedMsg('broadcast/01B1.json', { id: '01B1', ts: 't1', from: 'a', to: 'broadcast', body: 'first', reply_to: null })
  seedMsg('inbox/azure-fox/new/01N1.json', { id: '01N1', ts: 'tn', from: 'b', to: 'azure-fox', body: 'unread', expects_reply: true })
  seedMsg('inbox/azure-fox/cur/01C1.json', { id: '01C1', ts: 'tc', from: 'b', to: 'azure-fox', body: 'read', claimed_ts: 'tcc' })
  seedMsg('status/azure-fox.json', { alias: 'azure-fox', text: '干活', ts: 'ts1' })

  const a = buildArchive(dir)
  assert.deepEqual(a.counts, { broadcast: 2, inboxNew: 1, inboxCur: 1, status: 1, aliases: 1 })
  // 广播按 id 升序
  assert.deepEqual(a.broadcast.map((m) => m.id), ['01B1', '01B2'])
  // 信箱按 alias 归箱,字段保真(claimed_ts/expects_reply 保留)
  assert.equal(a.inbox['azure-fox'].new[0].expects_reply, true)
  assert.equal(a.inbox['azure-fox'].cur[0].claimed_ts, 'tcc')
  assert.equal(a.inbox['azure-fox'].cur[0].body, 'read')
  // status 保真含 ts
  assert.deepEqual(a.status[0], { alias: 'azure-fox', text: '干活', ts: 'ts1' })
  assert.equal(a.sourceDir, dir)
})

test('buildArchive:缺目录/空目录不抛、计数全 0', () => {
  const a = buildArchive(dir) // 空临时目录,无任何子目录
  assert.deepEqual(a.counts, { broadcast: 0, inboxNew: 0, inboxCur: 0, status: 0, aliases: 0 })
  assert.deepEqual(a.broadcast, [])
  assert.deepEqual(a.inbox, {})
  assert.deepEqual(a.status, [])
})

test('buildArchive:跳过坏 JSON 与非 .json(如 .tmp 目录),只无 alias 也只 new 的别名仍收录', () => {
  mkdirSync(join(dir, 'broadcast', '.tmp'), { recursive: true })       // 非 .json 子目录,应跳
  writeFileSync(join(dir, 'broadcast', 'bad.json'), '{not json')        // 坏 JSON,应跳
  seedMsg('broadcast/01OK.json', { id: '01OK', ts: 't', from: 'a', to: 'broadcast', body: 'ok' })
  seedMsg('inbox/only-new/new/01X.json', { id: '01X', ts: 't', from: 'b', to: 'only-new', body: 'x' }) // 只有 new、无 cur
  const a = buildArchive(dir)
  assert.equal(a.counts.broadcast, 1, '坏 JSON 与 .tmp 不计入')
  assert.equal(a.broadcast[0].id, '01OK')
  assert.deepEqual(a.inbox['only-new'].cur, [], '无 cur 箱 → 空数组')
  assert.equal(a.inbox['only-new'].new[0].id, '01X')
})

test('renderMarkdown:含计数、消息骨架(#shortref from→to)、reply/claimed 标记、status 行', () => {
  const archive = {
    sourceDir: '/x', exportedAt: '2026-06-18T00:00:00.000Z',
    counts: { broadcast: 1, inboxNew: 0, inboxCur: 1, status: 1, aliases: 1 },
    broadcast: [{ id: '01ABCDEF', ts: 't', from: 'coral-fox', to: 'broadcast', body: 'line1\nline2', reply_to: '01ZZZZZZ' }],
    inbox: { 'azure-fox': { new: [], cur: [{ id: '01CURXYZ', ts: 'tc', from: 'b', to: 'azure-fox', body: 'read', claimed_ts: 'tcc' }] } },
    status: [{ alias: 'azure-fox', text: '干活', ts: 'ts1' }],
  }
  const md = renderMarkdown(archive)
  assert.match(md, /广播 1/)                              // 计数行
  assert.match(md, /#ABCDEF/)                             // 广播 shortref(末6)
  assert.match(md, /coral-fox→broadcast/)                // from→to 骨架
  assert.match(md, /↩ZZZZZZ/)                            // reply 标记(shortref=末6)
  assert.ok(!md.includes('line1\nline2'), '多行 body 应被压平为单行')
  assert.match(md, /#CURXYZ/)                             // cur 消息
  assert.match(md, /claimed=tcc/)                         // claimed 标记
  assert.match(md, /azure-fox.*干活/)                     // status 行
})

test('parseArgs:--from / --out(空格与 = 两式)', () => {
  assert.deepEqual(parseArgs(['--from', '/d', '--out', '/o/prefix']), { from: '/d', out: '/o/prefix' })
  assert.deepEqual(parseArgs(['--from=/d2', '--out=/o2']), { from: '/d2', out: '/o2' })
  assert.deepEqual(parseArgs([]), {})
})
