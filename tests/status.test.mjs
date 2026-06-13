import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../scripts/lib/paths.mjs'
import { setStatus, getStatus, listWithStatus, formatAge } from '../scripts/lib/status.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('set/get 覆盖', () => {
  setStatus('amber-fox', '实现登录'); assert.equal(getStatus('amber-fox').text, '实现登录')
  setStatus('amber-fox', '改为审查'); assert.equal(getStatus('amber-fox').text, '改为审查')
})
test('get 不存在 null', () => assert.equal(getStatus('nobody'), null))
test('listWithStatus 联表活跃邻居与状态', () => {
  registerActive('amber-fox', 's1'); registerActive('jade-owl', 's2')
  setStatus('amber-fox', '正在写测试')
  const list = listWithStatus()
  assert.equal(list.find((x) => x.alias === 'amber-fox').text, '正在写测试')
  assert.equal(list.find((x) => x.alias === 'jade-owl').text, null)
})
test('formatAge 相对时间（纯函数，注入 now）', () => {
  const now = Date.parse('2026-06-13T12:00:00.000Z')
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
