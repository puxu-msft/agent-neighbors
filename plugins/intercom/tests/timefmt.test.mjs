import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clockOf, nowStamp, timeLabel, parseTimeBound } from '../lib/timefmt.mjs'

const ABS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/ // 总是带全年份 YYYY-MM-DD HH:MM:SS

test('clockOf 绝对全日期（含秒、含全年份）；非法→空', () => {
  assert.match(clockOf(new Date().toISOString()), ABS)
  assert.equal(clockOf(null), '')
  assert.equal(clockOf('bad'), '')
})
test('clockOf 总是带全年份（不再随 now 月份省略）', () => {
  const ts = '2026-06-15T08:00:00.000Z' // 6 月也带年份
  assert.match(clockOf(ts), /^\d{4}-/, '6 月仍带全年份')
})
test('nowStamp 绝对全日期（含秒、含全年份）', () => {
  assert.match(nowStamp(Date.now()), ABS)
})
test('timeLabel = 绝对全日期（不再相对、含全年份）；非法→空', () => {
  assert.match(timeLabel(new Date().toISOString()), ABS)
  assert.doesNotMatch(timeLabel(new Date(Date.now() - 5 * 60_000).toISOString()), /分钟前|刚刚/)
  assert.equal(timeLabel('bad'), '')
  assert.equal(timeLabel(null), '')
})

// ── parseTimeBound：时间区间边界解析（本地·含整日） ──
test('parseTimeBound 裸日期下界 = 本地当天 00:00:00.000', () => {
  const d = new Date(parseTimeBound('2026-06-25', { end: false }))
  assert.equal(d.getFullYear(), 2026)
  assert.equal(d.getMonth(), 5) // 6 月
  assert.equal(d.getDate(), 25)
  assert.deepEqual([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()], [0, 0, 0, 0])
})
test('parseTimeBound 裸日期上界 = 本地当天 23:59:59.999', () => {
  const d = new Date(parseTimeBound('2026-06-25', { end: true }))
  assert.deepEqual([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()], [23, 59, 59, 999])
})
test('parseTimeBound 同日下界 < 上界（形成闭区间）', () => {
  assert.ok(parseTimeBound('2026-06-25', { end: false }) < parseTimeBound('2026-06-25', { end: true }))
})
test('parseTimeBound 带时区绝对：Z 与 +08:00 各按自身语义', () => {
  assert.equal(parseTimeBound('2026-06-25T00:00:00Z'), Date.parse('2026-06-25T00:00:00Z'))
  assert.equal(parseTimeBound('2026-06-25T14:30:00+08:00'), Date.parse('2026-06-25T14:30:00+08:00'))
})
test('parseTimeBound 未给（null/undefined/空串）→ null', () => {
  assert.equal(parseTimeBound(null), null)
  assert.equal(parseTimeBound(undefined), null)
  assert.equal(parseTimeBound('   '), null)
})
test('parseTimeBound 非法 → NaN', () => {
  assert.ok(Number.isNaN(parseTimeBound('bad')))
  assert.ok(Number.isNaN(parseTimeBound('2026-13-45')), '月/日越界')
  assert.ok(Number.isNaN(parseTimeBound('2026-02-31')), '2 月无 31 日（JS 滚动应被拒）')
})
