import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
})

test('lock_acquire 持有 → ✅；同资源他人 → ❌ 含持有者', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  const a = await handlers.lock_acquire({ resource: 'src/auth/', from: 'amber-fox' })
  assert.match(a, /✅/); assert.match(a, /src\/auth/)
  const b = await handlers.lock_acquire({ resource: 'src/auth', from: 'jade-owl' })
  assert.match(b, /❌/); assert.match(b, /amber-fox/)
})
test('lock_acquire wait=true → 武装指令 + 强约定“仍未持有”', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  await handlers.lock_acquire({ resource: 'src/auth', from: 'amber-fox' })
  const b = await handlers.lock_acquire({ resource: 'src/auth', from: 'jade-owl', wait: true })
  assert.match(b, /--lock-free "src\/auth"/)
  assert.match(b, /仍未持有/)
})
test('lock_release 持有者可、非持有者不可', async () => {
  registerActive('amber-fox', 'sA'); registerActive('jade-owl', 'sB')
  await handlers.lock_acquire({ resource: 'src/auth', from: 'amber-fox' })
  assert.match(await handlers.lock_release({ resource: 'src/auth', from: 'jade-owl' }), /未释放/)
  assert.match(await handlers.lock_release({ resource: 'src/auth', from: 'amber-fox' }), /已释放/)
})
test('lock_list 空/有', async () => {
  registerActive('amber-fox', 'sA')
  assert.match(await handlers.lock_list(), /没有活动的资源锁/)
  await handlers.lock_acquire({ resource: 'src/auth', from: 'amber-fox', note: '改登录' })
  const l = await handlers.lock_list()
  assert.match(l, /src\/auth/); assert.match(l, /amber-fox/); assert.match(l, /改登录/)
})
test('lock_acquire 非法 resource → 抛', async () => {
  registerActive('amber-fox', 'sA')
  await assert.rejects(() => handlers.lock_acquire({ resource: '../escape', from: 'amber-fox' }))
})
