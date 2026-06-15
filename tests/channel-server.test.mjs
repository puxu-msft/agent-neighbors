import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp } from '../common/lib/paths.mjs'
import { listMessages, writeMessage } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { buildChannelServer, pump } from '../plugins/neighbors-channel/mcp/channel-server.mjs'
import { registerActive } from './helpers.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'chan-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  ensureDirs()
})

// 注入 notification 间谍：包裹 server.server.notification 收集推送，原方法不调用（离线无 transport）。
function spyNotifications(server) {
  const sent = []
  server.server.notification = (n) => { sent.push(n); return Promise.resolve() }
  return sent
}

async function connectClient(server) {
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  await Promise.all([server.connect(st), client.connect(ct)])
  return client
}

test('handshake：协商能力含 experimental claude/channel', async () => {
  const server = buildChannelServer()
  const client = await connectClient(server)
  const caps = client.getServerCapabilities()
  assert.ok(caps.experimental && caps.experimental['claude/channel'], '应协商出 claude/channel 实验能力')
  await client.close()
})

test('工具列表含 reply（to/body schema）', async () => {
  const server = buildChannelServer()
  const client = await connectClient(server)
  const { tools } = await client.listTools()
  const reply = tools.find((t) => t.name === 'reply')
  assert.ok(reply, '应注册 reply 工具')
  assert.ok(reply.inputSchema.properties.to, 'reply 应有 to 字段')
  assert.ok(reply.inputSchema.properties.body, 'reply 应有 body 字段')
  await client.close()
})

test('reply → handlers.send：from 由服务器从 sid 注入，写入目标信箱', async () => {
  const sid = 'sid-amber'
  writeSelf(sid, 'amber-fox')
  process.env.CLAUDE_CODE_SESSION_ID = sid
  registerActive('jade-owl', 'sid-jade')
  const server = buildChannelServer()
  const client = await connectClient(server)
  const res = await client.callTool({ name: 'reply', arguments: { to: 'jade-owl', body: 'hi' } })
  assert.match(res.content[0].text, /已发送/)
  const rows = listMessages(inboxNew('jade-owl'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].body, 'hi')
  assert.equal(rows[0].from, 'amber-fox')
  await client.close()
})

test('push：新邻居消息推一次；游标推进后第二次不再推', async () => {
  const sid = 'sid-amber'
  writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '私信内容', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '应推一条')
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /私信内容/)
  assert.equal(sent[0].params.meta.from, 'jade-owl')
  assert.equal(sent[0].params.meta.id, '01B')
  pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '游标已推进，第二次不再推')
})

test('self-echo 抑制：from===自己别名的消息不推', async () => {
  const sid = 'sid-amber'
  writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01C', ts: 't', from: 'amber-fox', to: 'amber-fox', body: '自己', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, '自己发的不应推')
})

test('meta 键安全：所有 meta 键匹配 /^[A-Za-z0-9_]+$/', async () => {
  const sid = 'sid-amber'
  writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01D', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'x', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1)
  for (const k of Object.keys(sent[0].params.meta)) {
    assert.match(k, /^[A-Za-z0-9_]+$/, `meta 键 ${k} 须仅含字母数字下划线`)
  }
})

test('别名竞态：未知 sid 无 .self → reply 抛“别名尚未就绪”', async () => {
  const sid = 'sid-nobody'
  process.env.CLAUDE_CODE_SESSION_ID = sid
  process.env.NEIGHBORS_CHAN_ALIAS_TRIES = '2'
  process.env.NEIGHBORS_CHAN_ALIAS_GAP_MS = '5'
  const server = buildChannelServer()
  const client = await connectClient(server)
  try {
    const res = await client.callTool({ name: 'reply', arguments: { to: 'jade-owl', body: 'hi' } })
    assert.ok(res.isError, '别名未就绪时 reply 应返回错误结果')
    assert.match(res.content[0].text, /别名尚未就绪/)
  } finally {
    delete process.env.NEIGHBORS_CHAN_ALIAS_TRIES
    delete process.env.NEIGHBORS_CHAN_ALIAS_GAP_MS
    await client.close()
  }
})
