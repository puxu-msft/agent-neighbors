import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { buildChannelServer, pump } from '../mcp/channel-server.impl.mjs'
import { readChanWatermark, writeChanWatermark } from '../lib/cursor.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// channel-centric A1：channel 投**一切 wake:true**（广播双水位之 chan 键 + 私信 claim(expectWake=true)），
// 逐条 await-resolve 后立即提交（HIGH A3）。用独立 namespace 隔离键空间，每个测试前 flush 本前缀。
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

// 经 Redis 消息端口播种。信箱按 sid keyed（§2.1）：seed 首参为收件会话 sid。
const seedBroadcast = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
const seedInboxNew = (sid, m) => getMessageStore().publish({ kind: 'inbox', sid, box: 'new' }, m)
const listInbox = (sid, box) => getMessageStore().list({ kind: 'inbox', sid, box })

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
// reject 版间谍：对 id ∈ failIds 的推送 reject（模拟传输异常），其余 resolve。
function spyNotificationsRejecting(server, failIds) {
  const sent = []
  server.server.notification = (n) => {
    sent.push(n)
    if (failIds.includes(n.params?.meta?.id)) return Promise.reject(new Error('transport down'))
    return Promise.resolve()
  }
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

t('push：wake:true 私信推一次 + claim(true) 移出 new；第二次不再推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '私信内容', reply_to: null, wake: true })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '应推一条')
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /私信内容/)
  assert.equal(sent[0].params.meta.from, 'jade-owl')
  assert.equal(sent[0].params.meta.id, '01B')
  assert.deepEqual((await listInbox('sid-amber', 'new')).map((m) => m.id), [], 'channel claim(true) → 移出 new')
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, '已 claim，第二次不再推')
})

t('wake:false 私信不由 channel 推（归钩子）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01F', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'fyi', reply_to: null }) // wake:false
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'wake:false 私信不经 channel')
  assert.deepEqual((await listInbox('sid-amber', 'new')).map((m) => m.id), ['01F'], '仍在 new（待钩子 claim(false)）')
})

t('并发 pump 不重复推送（per-sid 串行）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  // 一条 wake:true 广播：两次重叠 pump 在加锁前都会读到同一 null 水位。
  await seedBroadcast(
    { id: '01OVL', ts: 't', from: 'jade-owl', to: 'broadcast', body: '并发广播', reply_to: null, wake: true })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  // 不在两次之间 await：若无锁，两个泵都先读旧水位→各推一次→重复（len===2）。
  await Promise.all([pump(server, sid, 'amber-fox'), pump(server, sid, 'amber-fox')])
  const pushed = sent.filter((n) => n.params?.meta?.id === '01OVL')
  assert.equal(pushed.length, 1, '同一消息在并发下应恰好推一次（per-sid 锁串行）')
})

t('self-echo 抑制：from===自己别名的消息不推', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01C', ts: 't', from: 'amber-fox', to: 'amber-fox', body: '自己', reply_to: null, wake: true })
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
    { id: '01D', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'x', reply_to: null, wake: true })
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
  await pump(server, sid, null)
  assert.equal(sent.length, 0, '无别名时不应推送')
})

// ── 广播双水位之 chan 键：仅推 wake:true，水位无条件越过 wake:false（防卡死）。 ──
const bcast = (id, body, wake) => ({ id, ts: 't', from: 'jade-owl', to: 'broadcast', body, reply_to: null, ...(wake ? { wake: true } : {}) })

t('pump：wake=false 广播不推（防惊群），但 chan 水位仍推进越过其 _order（防卡死）', async () => {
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
  const c = await readChanWatermark(sid)
  assert.equal(c.broadcast, 3, 'chan 水位推进到所有广播 max 的 _order（越过未推的 B），否则游标卡死')
})

t('pump：纯 wake=false 广播 → 一条不推，chan 水位仍推进到其 _order（水位与 wake 无关）', async () => {
  const sid = 'sid-silent'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedBroadcast(bcast('01S', 'silent', false))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'wake=false 广播不推（防惊群）')
  const c = await readChanWatermark(sid)
  assert.equal(c.broadcast, 1, 'chan 水位仍推进越过它的 _order（防卡死）')
})

// ── HIGH A3：逐条 await-resolve 后立即提交，任一 reject 停在其前、水位不越过、下轮重试不双显。 ──
t('pump 逐条提交：中间一条 reject → 停在其前，chan 水位只到前一条；下轮重试不双显', async () => {
  const sid = 'sid-reject'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  // 三条 wake:true 广播 A=1,B=2,C=3；B 推送 reject。
  await seedBroadcast(bcast('01A', 'A', true))
  await seedBroadcast(bcast('01B', 'B', true))
  await seedBroadcast(bcast('01C', 'C', true))
  const server = buildChannelServer()
  const sent = spyNotificationsRejecting(server, ['01B'])
  await pump(server, sid, 'amber-fox')
  // A resolve → 推+提交；B reject → 停（C 不再尝试本轮）。
  assert.deepEqual(sent.map((n) => n.params.meta.id), ['01A', '01B'], 'A 推成功、B 尝试即 reject、C 本轮不推')
  const c1 = await readChanWatermark(sid)
  assert.equal(c1.broadcast, 1, '水位只推进到 A(_order=1)，不越过 reject 的 B')
  // 下一轮：传输恢复（全 resolve）。B、C 重试，A 不重推（水位已过）。
  const sent2 = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent2.map((n) => n.params.meta.id), ['01B', '01C'], '下轮只重试 B、C（A 不双显）')
  const c2 = await readChanWatermark(sid)
  assert.equal(c2.broadcast, 3, '全 resolve 后水位推进到 C(_order=3)')
})

t('pump 逐条提交：私信 reject → 不 claim、留 new、下轮重试不双显', async () => {
  const sid = 'sid-dmreject'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedInboxNew('sid-dmreject', { id: '01D', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'dm', reply_to: null, wake: true })
  const server = buildChannelServer()
  const sent1 = spyNotificationsRejecting(server, ['01D'])
  await pump(server, sid, 'amber-fox')
  assert.equal(sent1.length, 1, '尝试推一次')
  assert.deepEqual((await listInbox('sid-dmreject', 'new')).map((m) => m.id), ['01D'], 'reject → 不 claim，仍在 new')
  // 下轮恢复：重试 claim 成功、移出 new。
  const sent2 = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent2.length, 1, '下轮重试推一次（不双显——上轮未 claim，本轮才 claim）')
  assert.deepEqual((await listInbox('sid-dmreject', 'new')).map((m) => m.id), [], '本轮 claim(true) → 移出 new')
})

t('pump 初始化基线：runChannel 把 chan 水位设为广播当前 max（不重放积压）', async () => {
  // 直接验 pump 在 chan 水位已是 max 时不重推（init 行为由 runChannel 写，pump 据此过滤）。
  const sid = 'sid-base'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedBroadcast(bcast('01OLD', 'backlog', true)) // seq=1
  await writeChanWatermark(sid, { broadcast: 1 }) // 模拟 init：水位=当前 max
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, '水位=max → 积压不重放')
  // init 后新到的 wake:true 广播应推。
  await seedBroadcast(bcast('01NEW', 'after-init', true)) // seq=2
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id), ['01NEW'], 'init 后新广播推送')
  assert.equal((await readChanWatermark(sid)).broadcast, 2, '水位推进到新广播 _order')
})

// 源结构断言：channel-server 确实逐条 await-resolve 后提交（HIGH A3 命门），保持诚实。
t('源断言：pump 逐条 await pushOne 后再写水位/claim（非批量末尾一次）', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'channel-server.impl.mjs'),
    'utf8')
  assert.match(src, /await pushOne\(server, m\)/, '应逐条 await pushOne')
  assert.match(src, /writeChanWatermark\(sid,\s*\{\s*broadcast:\s*chanHigh\s*\}\)/, '广播 resolve 后逐条写 chan 水位')
  assert.match(src, /claim\(sid,\s*m\.id,\s*true\)/, '私信 resolve 后 claim(expectWake=true)')
})
