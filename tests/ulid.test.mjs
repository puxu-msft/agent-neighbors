import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ulid } from '../scripts/lib/ulid.mjs'
test('26 字符 Crockford', () => assert.match(ulid(), /^[0-9A-HJKMNP-TV-Z]{26}$/))
test('递增时间 → 递增 id', () => {
  const a = ulid(1000)
  const b = ulid(2000)
  assert.ok(b > a)
})
test('时钟回拨也不产生更小 id（严格单调）', () => {
  const a = ulid(2000)
  const b = ulid(1000) // seed 时间回退，但同进程 id 仍须 > 前一个（修正手写版乱序隐患）
  assert.ok(b > a, '即便 now 回拨，id 仍单调递增')
})
test('唯一', () => assert.equal(new Set(Array.from({ length: 1000 }, () => ulid(5000))).size, 1000))
test('同毫秒单调递增', () => {
  const a = ulid(5000)
  const b = ulid(5000)
  const c = ulid(5000)
  assert.ok(b > a && c > b)
})
