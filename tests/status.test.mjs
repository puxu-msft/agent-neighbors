import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs } from '../common/lib/paths.mjs'
import { setStatus, getStatus, listWithStatus } from '../common/lib/status.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('set/get 覆盖', async () => {
  await setStatus('amber-fox', '实现登录'); assert.equal((await getStatus('amber-fox')).text, '实现登录')
  await setStatus('amber-fox', '改为审查'); assert.equal((await getStatus('amber-fox')).text, '改为审查')
})
test('get 不存在 null', async () => assert.equal(await getStatus('nobody'), null))
test('listWithStatus 联表活跃邻居与状态（含 statusTs）', async () => {
  await registerActive('amber-fox', 's1'); await registerActive('jade-owl', 's2')
  await setStatus('amber-fox', '正在写测试')
  const list = await listWithStatus()
  const a = list.find((x) => x.alias === 'amber-fox')
  assert.equal(a.text, '正在写测试')
  assert.ok(a.statusTs, '有状态者带 statusTs')
  assert.equal(list.find((x) => x.alias === 'jade-owl').text, null)
})
