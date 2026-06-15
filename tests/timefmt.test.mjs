import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clockOf, nowStamp, timeLabel } from '../scripts/lib/timefmt.mjs'

const ABS = /^(\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/ // [YYYY-]MM-DD HH:MM:SS

test('clockOf 精简绝对（含秒，跨年才带年份）；非法→空', () => {
  const now = Date.now()
  assert.match(clockOf(new Date(now).toISOString(), now), ABS)
  assert.equal(clockOf(null, now), '')
  assert.equal(clockOf('bad', now), '')
})
test('clockOf 年份随 now 月份：1/12 月带年份，其余不带', () => {
  const ts = '2026-06-15T08:00:00.000Z'
  assert.match(clockOf(ts, Date.parse('2026-01-10T12:00:00Z')), /^\d{4}-/, '1 月带年份')
  assert.match(clockOf(ts, Date.parse('2026-12-10T12:00:00Z')), /^\d{4}-/, '12 月带年份')
  assert.doesNotMatch(clockOf(ts, Date.parse('2026-06-10T12:00:00Z')), /^\d{4}-/, '6 月不带年份')
})
test('nowStamp 精简绝对（含秒）', () => {
  assert.match(nowStamp(Date.now()), ABS)
})
test('timeLabel = 精简绝对（不再相对）；非法→空', () => {
  const now = Date.now()
  assert.match(timeLabel(new Date(now).toISOString(), now), ABS)
  assert.doesNotMatch(timeLabel(new Date(now - 5 * 60_000).toISOString(), now), /分钟前|刚刚/)
  assert.equal(timeLabel('bad', now), '')
  assert.equal(timeLabel(null, now), '')
})
