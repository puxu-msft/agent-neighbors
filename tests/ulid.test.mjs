import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ulid } from '../scripts/lib/ulid.mjs'
test('26 字符 Crockford', () => assert.match(ulid(), /^[0-9A-HJKMNP-TV-Z]{26}$/))
test('时间序', () => assert.ok(ulid(2000) > ulid(1000)))
test('唯一', () => assert.equal(new Set(Array.from({ length: 1000 }, () => ulid(5000))).size, 1000))
test('同毫秒单调递增', () => {
  const a = ulid(5000)
  const b = ulid(5000)
  const c = ulid(5000)
  assert.ok(b > a && c > b)
})
