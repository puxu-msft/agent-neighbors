import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirs, ensureInbox, inboxNew, inboxTmp, broadcastDir, broadcastTmpDir } from '../common/lib/paths.mjs'
import { listMessages, writeMessage } from '../common/lib/store.mjs'
import { writeSelf } from '../common/lib/identity.mjs'
import { buildChannelServer, pump } from '../plugins/neighbors-channel/mcp/channel-server.mjs'
import { writeChannelLive, channelLive } from '../common/lib/channelmark.mjs'
import { readChanCursor, writeChanCursor } from '../common/lib/chancursor.mjs'
import { deliveryMode } from '../common/lib/config.mjs'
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
  await writeSelf(sid, 'amber-fox')
  process.env.CLAUDE_CODE_SESSION_ID = sid
  await registerActive('jade-owl', 'sid-jade')
  const server = buildChannelServer()
  const client = await connectClient(server)
  const res = await client.callTool({ name: 'reply', arguments: { to: 'jade-owl', body: 'hi' } })
  assert.match(res.content[0].text, /amber-fox/) // 回执含服务器解析出的发方别名（from 注入）
  const rows = listMessages(inboxNew('jade-owl'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].body, 'hi')
  assert.equal(rows[0].from, 'amber-fox')
  await client.close()
})

test('push：新邻居消息推一次；游标推进后第二次不再推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '私信内容', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '应推一条')
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /私信内容/)
  assert.equal(sent[0].params.meta.from, 'jade-owl')
  assert.equal(sent[0].params.meta.id, '01B')
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '游标已推进，第二次不再推')
})

test('并发 pump 不重复推送（per-sid 串行）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  // 一条广播新消息：两次重叠 pump 在加锁前都会读到同一 null 游标。
  writeMessage(broadcastDir(), broadcastTmpDir(),
    { id: '01OVL', ts: 't', from: 'jade-owl', to: 'broadcast', body: '并发广播', reply_to: null, wake: true })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  // 不在两次之间 await：若无锁，两个泵都先读旧游标→各推一次→重复（len===2）。
  await Promise.all([pump(server, sid, 'amber-fox'), pump(server, sid, 'amber-fox')])
  const pushed = sent.filter((n) => n.params?.meta?.id === '01OVL')
  assert.equal(pushed.length, 1, '同一消息在并发下应恰好推一次（per-sid 锁串行）')
})

test('self-echo 抑制：from===自己别名的消息不推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01C', ts: 't', from: 'amber-fox', to: 'amber-fox', body: '自己', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, '自己发的不应推')
})

test('meta 键安全：所有 meta 键匹配 /^[A-Za-z0-9_]+$/', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01D', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'x', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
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
    assert.ok(res.content[0].text.includes('本会话别名尚未就绪，请稍后重试。'), `byte-pin（容 MCP envelope）: ${res.content[0].text}`)
  } finally {
    delete process.env.NEIGHBORS_CHAN_ALIAS_TRIES
    delete process.env.NEIGHBORS_CHAN_ALIAS_GAP_MS
    await client.close()
  }
})

// Step 1 wake de-dup：channel server operational 时写存活标记（main() 的副作用）。main() 跑 stdio + 永驻监听，
// 不可单元化；故在此(a)验标记原语在 deliveryMode≠hooks 下生效，(b)断言 channel-server 源确实 import+调用它，保持诚实。
test('存活标记原语：deliveryMode≠hooks 时 writeChannelLive 写出新鲜标记', () => {
  const sid = 'sid-live'
  delete process.env.CLAUDE_PLUGIN_OPTION_DELIVERY_MODE // → auto
  assert.notEqual(deliveryMode(), 'hooks')
  writeChannelLive(sid)
  assert.equal(channelLive(sid), true, 'auto 模式应写出新鲜存活标记')
})

test('pump 推进 cursor 但原样保留 init 写下的 Base（基线永不变）', async () => {
  const sid = 'sid-base'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  // 模拟 main() init：Base = inbox 当前 max，cursor = 同值；broadcast 侧留 null。
  await writeChanCursor(sid, { broadcast: null, inbox: '00BASE', broadcastBase: null, inboxBase: '00BASE' })
  // init 后到来的新私信 id > Base → 泵应推送并推进 cursor，但 Base 不动。
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'),
    { id: '01NEW', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'after-init', reply_to: null })
  const server = buildChannelServer()
  spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  const c = await readChanCursor(sid)
  assert.equal(c.inbox, '01NEW', '泵应把 inbox cursor 推进到新消息')
  assert.equal(c.inboxBase, '00BASE', 'Base 必须原样保留（永不变）')
  assert.equal(c.broadcastBase, null, '未触及的 Base 也须保留')
})

test('hooks 模式：channel-server 不写标记（源中以 deliveryMode()!==hooks 守卫）', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'neighbors-channel', 'mcp', 'channel-server.mjs'),
    'utf8')
  assert.match(src, /import\s*\{\s*writeChannelLive\s*\}\s*from\s*['"][^'"]*channelmark\.mjs['"]/, '应 import writeChannelLive')
  assert.match(src, /deliveryMode\(\)\s*!==\s*['"]hooks['"]/, '应以 deliveryMode()!==hooks 守卫写标记')
  assert.match(src, /writeChannelLive\(sid,\s*deliveryMode\(\)\)/, '应调用 writeChannelLive(sid, deliveryMode())')
})

// Step 3：启用 channel 插件即断言「本会话用 channel 推送投递」→ 默认开内容去重。
// 自动检测推送落地不可能（fire-and-forget、接收侧无 hook），故用「插件启用」作 Tier1 断言：
// plugin.json 默认 DELIVERY_MODE=channel → channel server 写 mark=channel → on-stop/post-tool-use 去重。
test('插件默认 DELIVERY_MODE=channel（启用 channel 插件即断言→默认内容去重）', () => {
  const pj = JSON.parse(readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'neighbors-channel', '.claude-plugin', 'plugin.json'),
    'utf8'))
  assert.equal(pj.userConfig.DELIVERY_MODE.default, 'channel',
    '启用 neighbors-channel 即断言用 channel 投递 → 默认 channel（mark=channel → 钩子去重，消除重复显示）')
})

// ── 惊群修复：pump 广播仅推 wake=true（防 channel 路径惊群），但 maxB 水位与 wake 解耦（命门：必须越过 wake=false 广播，否则游标卡死） ──
const bcast = (id, body, wake) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

test('pump：wake=false 广播不推（防惊群），但 cursor.broadcast 仍推进越过其 _order（防卡死）', async () => {
  const sid = 'sid-wakemix'
  writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  // A wake=true、B wake=false（夹心）、C wake=true
  writeMessage(broadcastDir(), broadcastTmpDir(), bcast('01A', 'A-wake', true))
  writeMessage(broadcastDir(), broadcastTmpDir(), bcast('01B', 'B-silent', false))
  writeMessage(broadcastDir(), broadcastTmpDir(), bcast('01C', 'C-wake', true))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id).sort(), ['01A', '01C'], '只推 wake=true 广播 A/C，不推 wake=false 的 B（防惊群）')
  const c = await readChanCursor(sid)
  assert.equal(c.broadcast, '01C', 'maxB 命门：cursor.broadcast 推进到所有广播 max（越过未推的 B），否则游标卡死')
})

test('pump：纯 wake=false 广播 → 一条不推，cursor 仍推进到其 _order（水位与 wake 无关）', async () => {
  const sid = 'sid-silent'
  writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  writeMessage(broadcastDir(), broadcastTmpDir(), bcast('01S', 'silent', false))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'wake=false 广播不推（防惊群）')
  const c = await readChanCursor(sid)
  assert.equal(c.broadcast, '01S', 'cursor 仍推进越过它（防卡死）')
})
