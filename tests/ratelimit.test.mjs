import { test } from 'node:test'
import assert from 'node:assert/strict'
import { broadcastWaitSeconds } from '../scripts/lib/ratelimit.mjs'

const now = Date.parse('2026-06-13T12:00:00.000Z')
const m = (from, ts) => ({ from, ts })
const ago = (ms) => new Date(now - ms).toISOString()

test('minInterval<=0 → 不限（恒 0）', () => {
  assert.equal(broadcastWaitSeconds([m('a', ago(0))], 'a', now, 0), 0)
  assert.equal(broadcastWaitSeconds([m('a', ago(0))], 'a', now, -5), 0)
})
test('无该 from 的历史广播 → 0', () => {
  assert.equal(broadcastWaitSeconds([m('b', ago(0))], 'a', now, 30), 0)
  assert.equal(broadcastWaitSeconds([], 'a', now, 30), 0)
})
test('距上次未满间隔 → 返回剩余秒（向上取整）', () => {
  assert.equal(broadcastWaitSeconds([m('a', ago(10_000))], 'a', now, 30), 20)
})
test('已超过间隔 → 0', () => {
  assert.equal(broadcastWaitSeconds([m('a', ago(40_000))], 'a', now, 30), 0)
})
test('多条只看该 from 的最近一条', () => {
  const msgs = [m('a', ago(100_000)), m('a', ago(5_000)), m('b', ago(0))]
  assert.equal(broadcastWaitSeconds(msgs, 'a', now, 30), 25)
})
test('非法 ts 跳过', () => {
  assert.equal(broadcastWaitSeconds([m('a', 'bad')], 'a', now, 30), 0)
})
