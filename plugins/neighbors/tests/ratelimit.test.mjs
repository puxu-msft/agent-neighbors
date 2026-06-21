import { test } from 'node:test'
import assert from 'node:assert/strict'
import { broadcastWaitSeconds } from '../lib/ratelimit.mjs'

const now = Date.parse('2026-06-13T12:00:00.000Z')
// 真广播 to==='broadcast'（B2：限频只看真广播，跳过项目室 presence 等 to!=='broadcast'）。
const m = (from, ts) => ({ from, ts, to: 'broadcast' })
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
// B2：项目室 presence（to==='#__project__'，from=自己）不计为广播——否则自己的「加入项目室」
// presence 会令首条真广播误判过频。
test('跳过 presence（to!=="broadcast"）：自己的 join presence 不触发限频', () => {
  const presence = { from: 'a', ts: ago(0), to: '#__project__' } // 自己刚发的 presence
  assert.equal(broadcastWaitSeconds([presence], 'a', now, 30), 0, 'presence 不计为广播 → 可立即真广播')
  // 真广播 + presence 混合：只看真广播那条的时间
  const mixed = [{ from: 'a', ts: ago(5_000), to: 'broadcast' }, presence]
  assert.equal(broadcastWaitSeconds(mixed, 'a', now, 30), 25, '只看真广播，presence 的更近时间不影响')
})
