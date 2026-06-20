import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { buildChannelServer, pump } from '../mcp/channel-server.impl.mjs'
import { writeChannelLive, channelLive } from '../lib/channelmark.mjs'
import { readChanCursor, writeChanCursor } from '../lib/chancursor.mjs'
import { deliveryMode } from '../lib/config.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// 阶段1 Redis 单后端：消息/self/游标全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-channel-server'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 经 Redis 消息端口播种（替代裸 FS writeMessage；pump 现经 store 读，FS 写读不到）。
const seedBroadcast = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
// 信箱按 sid keyed（§2.1）：pump 读 inbox:<sid>，故 seed 首参为收件会话 sid。
const seedInboxNew = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'chan-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
  ensureDirs()
})

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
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

t('handshake：协商能力含 experimental claude/channel', async () => {
  const server = buildChannelServer()
  const client = await connectClient(server)
  const caps = client.getServerCapabilities()
  assert.ok(caps.experimental && caps.experimental['claude/channel'], '应协商出 claude/channel 实验能力')
  await client.close()
})

t('零工具：纯推送泵不注册 tools 能力（reply 已折叠进 chat 的 send）', async () => {
  const server = buildChannelServer()
  const client = await connectClient(server)
  const caps = client.getServerCapabilities()
  assert.ok(!caps.tools, 'channel server 不应协商 tools 能力（无任何工具注册）')
  await client.close()
})

t('push：新邻居消息推一次；游标推进后第二次不再推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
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

t('并发 pump 不重复推送（per-sid 串行）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  // 一条广播新消息：两次重叠 pump 在加锁前都会读到同一 null 游标。
  await seedBroadcast(
    { id: '01OVL', ts: 't', from: 'jade-owl', to: 'broadcast', body: '并发广播', reply_to: null, wake: true })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  // 不在两次之间 await：若无锁，两个泵都先读旧游标→各推一次→重复（len===2）。
  await Promise.all([pump(server, sid, 'amber-fox'), pump(server, sid, 'amber-fox')])
  const pushed = sent.filter((n) => n.params?.meta?.id === '01OVL')
  assert.equal(pushed.length, 1, '同一消息在并发下应恰好推一次（per-sid 锁串行）')
})

t('self-echo 抑制：from===自己别名的消息不推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01C', ts: 't', from: 'amber-fox', to: 'amber-fox', body: '自己', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, '自己发的不应推')
})

t('meta 键安全：所有 meta 键匹配 /^[A-Za-z0-9_]+$/', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01D', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'x', reply_to: null })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1)
  for (const k of Object.keys(sent[0].params.meta)) {
    assert.match(k, /^[A-Za-z0-9_]+$/, `meta 键 ${k} 须仅含字母数字下划线`)
  }
})

t('别名竞态：未知 sid 无 .self → pump 无别名直接返回（不推、不崩）', async () => {
  const sid = 'sid-nobody'
  process.env.CLAUDE_CODE_SESSION_ID = sid
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  // 别名未就绪：main() 会 resolveAlias 失败而早退；pump 拿不到 alias 也应安全空转。
  await pump(server, sid, null)
  assert.equal(sent.length, 0, '无别名时不应推送')
})

// Step 1 wake de-dup：channel server operational 时写存活标记（main() 的副作用）。main() 跑 stdio + 永驻监听，
// 不可单元化；故在此(a)验标记原语在 deliveryMode≠hooks 下生效，(b)断言 channel-server 源确实 import+调用它，保持诚实。
t('存活标记原语：deliveryMode≠hooks 时 writeChannelLive 写出新鲜标记', () => {
  const sid = 'sid-live'
  delete process.env.CLAUDE_PLUGIN_OPTION_DELIVERY_MODE // → auto
  assert.notEqual(deliveryMode(), 'hooks')
  writeChannelLive(sid)
  assert.equal(channelLive(sid), true, 'auto 模式应写出新鲜存活标记')
})

t('pump 推进 cursor 但原样保留 init 写下的 Base（基线永不变）', async () => {
  const sid = 'sid-base'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  // 模拟 main() init：Base = inbox 当前 max，cursor = 同值；broadcast 侧留 null。
  // Redis 下 _order=数值 seq；Base 用数值 0（低于首条 publish 的 seq=1），与单部署内 _order 类型一致
  // （deliver.mjs：单部署内 _order 类型一致，FS 全串 / Redis 全数值，朴素 > / < 可比）。
  await writeChanCursor(sid, { broadcast: null, inbox: 0, broadcastBase: null, inboxBase: 0 })
  // init 后到来的新私信 _order(seq=1) > Base(0) → 泵应推送并推进 cursor，但 Base 不动。
  await seedInboxNew('sid-base',
    { id: '01NEW', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'after-init', reply_to: null })
  const server = buildChannelServer()
  spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  const c = await readChanCursor(sid)
  assert.equal(c.inbox, 1, '泵应把 inbox cursor 推进到新消息的 _order（Redis seq=数值）')
  assert.equal(c.inboxBase, 0, 'Base 必须原样保留（永不变）')
  assert.equal(c.broadcastBase, null, '未触及的 Base 也须保留')
})

t('hooks 模式：channel-server 不写标记（源中以 deliveryMode()!==hooks 守卫）', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'channel-server.impl.mjs'),
    'utf8')
  assert.match(src, /import\s*\{\s*writeChannelLive\s*\}\s*from\s*['"][^'"]*channelmark\.mjs['"]/, '应 import writeChannelLive')
  assert.match(src, /deliveryMode\(\)\s*!==\s*['"]hooks['"]/, '应以 deliveryMode()!==hooks 守卫写标记')
  assert.match(src, /writeChannelLive\(sid,\s*deliveryMode\(\)\)/, '应调用 writeChannelLive(sid, deliveryMode())')
})

// Step 3：channel 推送投递 → 默认开内容去重（DELIVERY_MODE 旋钮默认 channel）。
// 自动检测推送落地不可能（fire-and-forget、接收侧无 hook），故以默认 channel 断言：
// plugin.json 默认 DELIVERY_MODE=channel → channel server 写 mark=channel → on-stop/post-tool-use 去重。
t('插件默认 DELIVERY_MODE=channel（合并后单插件默认内容去重）', () => {
  const pj = JSON.parse(readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json'),
    'utf8'))
  assert.equal(pj.userConfig.DELIVERY_MODE.default, 'channel',
    '合并后 neighbors 插件默认 channel（mark=channel → 钩子去重，消除重复显示）')
})

// ── 惊群修复：pump 广播仅推 wake=true（防 channel 路径惊群），但 maxB 水位与 wake 解耦（命门：必须越过 wake=false 广播，否则游标卡死） ──
const bcast = (id, body, wake) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

t('pump：wake=false 广播不推（防惊群），但 cursor.broadcast 仍推进越过其 _order（防卡死）', async () => {
  const sid = 'sid-wakemix'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  // A wake=true、B wake=false（夹心）、C wake=true。Redis seq 按 publish 顺序：A=1,B=2,C=3。
  await seedBroadcast(bcast('01A', 'A-wake', true))
  await seedBroadcast(bcast('01B', 'B-silent', false))
  await seedBroadcast(bcast('01C', 'C-wake', true))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id).sort(), ['01A', '01C'], '只推 wake=true 广播 A/C，不推 wake=false 的 B（防惊群）')
  const c = await readChanCursor(sid)
  assert.equal(c.broadcast, 3, 'maxB 命门：cursor.broadcast 推进到所有广播 max 的 _order（越过未推的 B），否则游标卡死')
})

t('pump：纯 wake=false 广播 → 一条不推，cursor 仍推进到其 _order（水位与 wake 无关）', async () => {
  const sid = 'sid-silent'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedBroadcast(bcast('01S', 'silent', false))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'wake=false 广播不推（防惊群）')
  const c = await readChanCursor(sid)
  assert.equal(c.broadcast, 1, 'cursor 仍推进越过它的 _order（防卡死）')
})
