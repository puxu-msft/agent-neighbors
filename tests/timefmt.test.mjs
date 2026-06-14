import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatAge, clockOf, nowStamp, timeLabel } from '../scripts/lib/timefmt.mjs'

const now = Date.parse('2026-06-13T12:00:00.000Z')

test('formatAge 相对时间（纯函数，注入 now）', () => {
  assert.equal(formatAge(null, now), null, '无 ts → null')
  assert.equal(formatAge('not-a-date', now), null, '非法 ts → null')
  assert.equal(formatAge(new Date(now - 30_000).toISOString(), now), '刚刚')
  assert.equal(formatAge(new Date(now).toISOString(), now), '刚刚')
  assert.equal(formatAge(new Date(now + 10_000).toISOString(), now), '刚刚', '时钟偏移/未来 → 刚刚')
  assert.equal(formatAge(new Date(now - 5 * 60_000).toISOString(), now), '5 分钟前')
  assert.equal(formatAge(new Date(now - 59 * 60_000).toISOString(), now), '59 分钟前')
  assert.equal(formatAge(new Date(now - 3 * 3_600_000).toISOString(), now), '3 小时前')
  assert.equal(formatAge(new Date(now - 2 * 86_400_000).toISOString(), now), '2 天前')
})

// 绝对时间用本地 TZ，故断言结构（避免跨机/CI 的 TZ 漂移），不钉死具体值。
test('clockOf 绝对本地 MM-DD HH:MM；非法→空', () => {
  assert.match(clockOf(new Date(now).toISOString()), /^\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(clockOf(null), '')
  assert.equal(clockOf('bad'), '')
})
test('nowStamp 当前 YYYY-MM-DD HH:MM', () => {
  assert.match(nowStamp(now), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
})
test('timeLabel 相对·绝对；非法 ts → 空', () => {
  const fresh = new Date(now - 30_000).toISOString()
  assert.match(timeLabel(fresh, now), /^刚刚·\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.match(timeLabel(new Date(now - 5 * 60_000).toISOString(), now), /^5 分钟前·\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(timeLabel('bad', now), '', '非法 ts → 空（调用方不加）')
  assert.equal(timeLabel(null, now), '')
})
