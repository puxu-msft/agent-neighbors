import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, inboxNew } from '../scripts/lib/paths.mjs'
import { listMessages } from '../scripts/lib/store.mjs'
import { handlers } from '../mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  ensureDirs()
})
test('send 广播写文件', async () => {
  assert.match(await handlers.neighbors_send({ from: 'amber-fox', to: 'broadcast', body: 'hi' }), /已发送/)
  const rows = listMessages(broadcastDir())
  assert.equal(rows.length, 1); assert.equal(rows[0].body, 'hi'); assert.ok(rows[0].id)
})
test('send 点对点校验在线并写 inbox/new', async () => {
  registerActive('jade-owl', 's2')
  await handlers.neighbors_send({ from: 'amber-fox', to: 'jade-owl', body: '私信' })
  assert.equal(listMessages(inboxNew('jade-owl'))[0].body, '私信')
})
test('send 目标不在线报错', async () => {
  await assert.rejects(() => handlers.neighbors_send({ from: 'amber-fox', to: 'ghost', body: 'x' }), /不在线|不存在/)
})
test('send 缺 from 报错', async () => {
  await assert.rejects(() => handlers.neighbors_send({ to: 'broadcast', body: 'x' }), /from/)
})
test('status 更新后 list 呈现', async () => {
  registerActive('amber-fox', 's1')
  await handlers.neighbors_status({ from: 'amber-fox', text: '正在写测试' })
  const t = await handlers.neighbors_list({})
  assert.match(t, /amber-fox/); assert.match(t, /正在写测试/)
})
