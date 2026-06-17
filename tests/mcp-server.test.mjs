import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, inboxCur, ensureInbox } from '../common/lib/paths.mjs'
import { listMessages, writeMessage } from '../common/lib/store.mjs'
import { handlers, buildServer } from '../plugins/neighbors/mcp/neighbors-server.mjs'
import { registerActive } from './helpers.mjs'
import { noNeighbors, noMessages } from '../common/lib/messages.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// send/status/lock 不再收 from：服务器从注入的 CLAUDE_CODE_SESSION_ID 经 resolveAlias 解析 .self 别名后回填。
// 故发方测试须 (1) 设 sid（下为 's1'），(2) registerActive(别名, 's1') 建 sid→别名映射使首试命中。
// NEIGHBORS_ALIAS_TRIES/GAP=1：未注册时不空轮询 10s（错误路径用例靠它快速返回 null）。
beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  process.env.CLAUDE_CODE_SESSION_ID = 's1'
  process.env.NEIGHBORS_ALIAS_TRIES = '1'
  process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  ensureDirs()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.NEIGHBORS_ALIAS_TRIES
  delete process.env.NEIGHBORS_ALIAS_GAP_MS
})
test('send 广播写文件', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.send({ to: 'broadcast', body: 'hi' }), /已发送/)
  const rows = listMessages(broadcastDir())
  assert.equal(rows.length, 1); assert.equal(rows[0].body, 'hi'); assert.ok(rows[0].id)
  assert.equal(rows[0].from, 'amber-fox', 'from 由服务器从 sid 解析回填')
})
test('send 点对点校验在线并写 inbox/new', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.send({ to: 'jade-owl', body: '私信' })
  assert.equal(listMessages(inboxNew('jade-owl'))[0].body, '私信')
})
test('send 目标不在线报错', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: 'ghost', body: 'x' }), /不在线|不存在/)
})
test('send 会话别名未就绪报错（不再要模型填 from）', async () => {
  // 不注册 s1 的 .self → resolveAlias 即返回 null（TRIES=1，无轮询）。
  await assert.rejects(() => handlers.send({ to: 'broadcast', body: 'x' }), /尚未就绪|稍后重试/)
})
test('send 默认不限 body 长度（信任）；设 MESSAGE_MAX_CHARS 后过长被拒', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.send({ to: 'broadcast', body: 'x'.repeat(50000) }), /已发送/)
  process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS = '100'
  try {
    await assert.rejects(() => handlers.send({ to: 'broadcast', body: 'x'.repeat(101) }), /过长|精简|拆分/)
    assert.match(await handlers.send({ to: 'broadcast', body: 'x'.repeat(100) }), /已发送/)
  } finally {
    delete process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS
  }
})
test('send 拒绝自发自收（to===from）', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: 'amber-fox', body: 'x' }), /自己|self|自发自收/)
})
test('status 默认不限长度（信任）；设 STATUS_MAX_CHARS 后过长被拒', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.status({ text: 'x'.repeat(50000) }), /已更新/)
  process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS = '100'
  try {
    await assert.rejects(() => handlers.status({ text: 'x'.repeat(101) }), /过长|精简/)
    assert.match(await handlers.status({ text: 'x'.repeat(100) }), /已更新/)
  } finally {
    delete process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS
  }
})
test('send 广播限频：设 BROADCAST_MIN_INTERVAL 后过频被拒；点对点不受限', async () => {
  await registerActive('amber-fox', 's1')
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '60'
  try {
    assert.match(await handlers.send({ to: 'broadcast', body: '一' }), /已发送/)
    await assert.rejects(() => handlers.send({ to: 'broadcast', body: '二' }), /过于频繁|等/)
    await registerActive('jade-owl', 's2') // 点对点不受广播限频影响
    assert.match(await handlers.send({ to: 'jade-owl', body: '私' }), /jade-owl/)
  } finally {
    delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL
  }
})
test('send 广播默认不限频', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.send({ to: 'broadcast', body: '1' })
  assert.match(await handlers.send({ to: 'broadcast', body: '2' }), /已发送/)
})
test('status 更新后 list 呈现', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.status({ text: '正在写测试' })
  const t = await handlers.list({})
  assert.match(t, /amber-fox/); assert.match(t, /正在写测试/)
})
test('list 显示状态新鲜度+绝对时间+当前时间锚点', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.status({ text: '改 auth' })
  const t = await handlers.list({})
  assert.match(t, /^当前时间 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}。/, '带当前时间锚点（时间戳格式是契约；头部措辞不钉）')
  assert.match(t, /amber-fox：改 auth（(\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}）/, '精简绝对时间')
})
test('list 对无状态邻居不加新鲜度后缀', async () => {
  await registerActive('jade-owl', 's2')
  const t = await handlers.list({})
  assert.match(t, /jade-owl：（无任务简述）/)
  assert.doesNotMatch(t, /（无任务简述）（/)
})
test('list 在注册表疑似格式失效时给出降级提示', async () => {
  const sdir = join(process.env.CLAUDE_CONFIG_DIR, 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, 'weird.json'), JSON.stringify({ nope: 1 })) // 无合规记录
  const t = await handlers.list({})
  assert.match(t, /失效|更新.*插件/)
  assert.match(t, /收发不受影响|不受影响/)
})
test('query 按渠道定界：broadcast 只出广播 / inbox 只出私信，且只读不移动', async () => {
  // 直接构造消息文件
  ensureInbox('amber-fox')
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01A', ts: 't', from: 'jade-owl', to: 'broadcast', body: '广播1', reply_to: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '私信1', reply_to: null })
  // broadcast 渠道：只读广播
  const onlyBroadcast = await handlers.query({ channel: 'broadcast' })
  assert.match(onlyBroadcast, /广播1/)
  assert.doesNotMatch(onlyBroadcast, /私信1/)
  // inbox 渠道（带 as）：只读私信
  const inbox = await handlers.query({ channel: 'inbox', as: 'amber-fox' })
  assert.match(inbox, /私信1/)
  assert.doesNotMatch(inbox, /广播1/)
  // 只读不移动：私信仍在 new，cur 为空
  assert.equal(listMessages(inboxNew('amber-fox')).length, 1)
  assert.equal(listMessages(inboxCur('amber-fox')).length, 0)
})
test('query 显示消息相对·绝对时间 + 当前时间锚点', async () => {
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01Z', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '新鲜广播', reply_to: null })
  const t = await handlers.query({ channel: 'broadcast' })
  assert.match(t, /^当前时间 (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}。/, '带当前时间锚点')
  assert.match(t, /新鲜广播/)
  assert.match(t, /· (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, '精简绝对时间')
})
test('query 显示 #编号与回复标记（线程化）', async () => {
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  const t = await handlers.query({ channel: 'broadcast' })
  assert.match(t, /#234567/, '原帖应有自身短号')
  assert.match(t, /↩#234567/, '回帖应标注回复了 #234567')
})
test('安全：query 的 as 含路径穿越被拒', async () => {
  await assert.rejects(() => handlers.query({ channel: 'broadcast', as: '../../../../etc/x' }), /非法别名/)
})
test('安全：send 的 to 含路径穿越被拒', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: '../../../tmp/evil', body: 'x' }), /非法别名/)
})
test('懒创建：list/query 空项目不抛错；send 自建落盘', async () => {
  assert.equal(await handlers.list({}), noNeighbors())
  assert.equal(await handlers.query({ channel: 'inbox', as: 'amber-fox' }), noMessages())
  await registerActive('amber-fox', 's1') // send 前建发方 sid→别名映射
  await handlers.send({ to: 'broadcast', body: 'hi' })
  assert.equal(listMessages(broadcastDir())[0].body, 'hi')
})
test('buildServer 注册 6 个工具并经 MCP 协议可调用', async () => {
  await registerActive('amber-fox', 's1')
  const server = buildServer()
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  await Promise.all([server.connect(serverT), client.connect(clientT)])
  const { tools } = await client.listTools()
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['list', 'lock', 'lock_list', 'query', 'send', 'status'])
  const res = await client.callTool({ name: 'send', arguments: { to: 'broadcast', body: 'hi-mcp' } })
  assert.match(res.content[0].text, /已发送/)
  assert.equal(listMessages(broadcastDir())[0].body, 'hi-mcp')
  await client.close()
})
