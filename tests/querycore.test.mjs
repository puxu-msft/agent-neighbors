import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectMessages } from '../common/lib/querycore.mjs'

// 工具：构造消息（_order 与 id 可独立指定，用于独立 oracle）
const M = (id, order, extra = {}) => ({ id, _order: order, from: 'a', to: 'broadcast', ts: '', body: 'b', reply_to: null, expects_reply: false, ...extra })

test('排序独立 oracle：输出跟随 _order 而非 id 词序', () => {
  // id 词序 zzz < ... 反于 _order：id='zzz' order=1, id='aaa' order=2 → 升序应 zzz(1) 再 aaa(2)
  const msgs = [M('aaa000', 2), M('zzz000', 1)]
  const { page } = selectMessages(msgs, { limit: 20, offset: 0 })
  assert.deepEqual(page.map((m) => m.id), ['zzz000', 'aaa000'], '必须按 _order 升序，不是 id')
})

test('默认页：取最近 limit 条（升序展示）', () => {
  const msgs = [M('i1', 1), M('i2', 2), M('i3', 3)]
  const { page } = selectMessages(msgs, { limit: 2, offset: 0 })
  assert.deepEqual(page.map((m) => m.id), ['i2', 'i3'])
})

test('offset：从最近端跳过 N 条', () => {
  const msgs = [M('i1', 1), M('i2', 2), M('i3', 3)]
  const { page } = selectMessages(msgs, { limit: 2, offset: 1 })
  assert.deepEqual(page.map((m) => m.id), ['i1', 'i2'])
})

test('游标 before：取紧邻锚点的更旧页', () => {
  const msgs = [M('01AAAA111111', 1), M('01BBBB222222', 2), M('01CCCC333333', 3)]
  const { page, footerDir } = selectMessages(msgs, { before: '333333', limit: 1 })
  assert.deepEqual(page.map((m) => m.id), ['01BBBB222222'])
  assert.equal(footerDir, 'before') // 01AAAA111111 更旧，仍有
})

test('游标 after：取紧邻锚点的更新页', () => {
  const msgs = [M('01AAAA111111', 1), M('01BBBB222222', 2), M('01CCCC333333', 3)]
  const { page } = selectMessages(msgs, { after: '111111', limit: 1 })
  assert.deepEqual(page.map((m) => m.id), ['01BBBB222222'])
})

test('锚点找不到 → error not-found', () => {
  const r = selectMessages([M('01AAAA111111', 1)], { before: 'nope00', limit: 5 })
  assert.equal(r.error, 'not-found')
})

test('锚点歧义（末6位碰撞）→ error ambiguous', () => {
  // 两 id 均 >6 字符且末6位同为 '999999' → shortRef 碰撞，匹配 >1
  const r = selectMessages([M('01XXXX999999', 1), M('01YYYY999999', 2)], { before: '999999', limit: 5 })
  assert.equal(r.error, 'ambiguous')
})

test('sender 过滤', () => {
  const msgs = [M('i1', 1, { from: 'a' }), M('i2', 2, { from: 'b' })]
  const { page } = selectMessages(msgs, { sender: 'b', limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['i2'])
})

test('contains 大小写不敏感', () => {
  const msgs = [M('i1', 1, { body: 'Hello World' }), M('i2', 2, { body: 'bye' })]
  const { page } = selectMessages(msgs, { contains: 'hello', limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['i1'])
})

test('unanswered：保留 as 未回复的 expects_reply、排除已回复与自发', () => {
  const msgs = [
    M('q1aaaa', 1, { from: 'x', expects_reply: true }), // x 问，as 未回 → 留
    M('q2bbbb', 2, { from: 'x', expects_reply: true }), // x 问，as 回过 → 去
    M('q3cccc', 3, { from: 'me', expects_reply: true }), // 自发 → 去
    M('q4dddd', 4, { from: 'x', expects_reply: false }), // 非求回应 → 去
  ]
  const repliedRefs = new Set(['q2bbbb']) // as 回过 q2
  const { page } = selectMessages(msgs, { unanswered: true, viewer: 'me', repliedRefs, limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['q1aaaa'])
})

test('空集 → page 为空数组', () => {
  const { page } = selectMessages([], { limit: 20 })
  assert.deepEqual(page, [])
})
