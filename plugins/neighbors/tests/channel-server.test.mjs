import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirs, ensureInbox } from '../lib/paths.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { buildChannelServer, pump, subscribeKeyspace } from '../mcp/channel-server.impl.mjs'
// R2：roomcursor 已迁入 RoomStore——本地 shim 经 getRoomStore() 复现原 read/write/delete 水位 API。
const readRoomChanWatermark = (sid, rid) => getRoomStore().readChanWatermark(sid, rid)
const writeRoomChanWatermark = (sid, rid, order) => getRoomStore().writeChanWatermark(sid, rid, order)
import { joinProjectRoom, PROJECT_RID } from '../lib/room.mjs'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// channel-centric A1 + B2：channel 投**一切 wake:true**（项目室 __project__=广播的 chan 水位 + 私信 claim(expectWake=true)），
// 逐条 await-resolve 后立即提交（HIGH A3）。广播=项目室 __project__：pump 须本会话是成员才扫广播——
// 凡测广播 pump 的会话先 joinProjectRoom（基线 null）。用独立 namespace 隔离键空间，每个测试前 flush 本前缀。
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
const seedBroadcast = (m) => getRoomStore().post(PROJECT_RID, m)
const seedInboxNew = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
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
  await joinProjectRoom({ sid, alias: null }) // 项目室成员（基线 null）→ pump 扫广播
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

t('self-echo 抑制：from_sid===本会话 sid 的消息不推（self-skip 按 sid 非别名）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew('sid-amber',
    { id: '01C', ts: 't', from: 'amber-fox', to: 'amber-fox', body: '自己', reply_to: null, wake: true, from_sid: sid })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, '自己发的（from_sid===sid）不应推')
})

t('别名回收：from_sid≠本会话 sid 的同名别名私信仍推（不当自己跳过）', async () => {
  // S1(sid1, amber-fox)发私信后死、别名 amber-fox 被本会话(sid-amber)认领。本会话投递不得跳过 S1 那条。
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox')
  ensureInbox('amber-fox')
  await seedInboxNew(sid,
    { id: '01R', ts: 't', from: 'amber-fox', to: 'amber-fox', body: 'S1 旧私信', reply_to: null, wake: true, from_sid: 'sid1' })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 1, 'from 别名同名但 from_sid=sid1≠本会话 sid → 正常推（别名回收洞已根治）')
  assert.equal(sent[0].params.meta.id, '01R')
})

t('别名回收：from_sid≠本会话 sid 的同名别名广播仍推（房间 self-skip 按 sid）', async () => {
  const sid = 'sid-amber'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await joinProjectRoom({ sid, alias: null }) // 项目室成员（基线 null）
  await seedBroadcast(
    { id: '01RB', ts: 't', from: 'amber-fox', to: 'broadcast', body: 'S1 旧广播', reply_to: null, wake: true, from_sid: 'sid1' })
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id), ['01RB'], '同名别名旧广播按 from_sid 不跳过，正常推')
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
  await joinProjectRoom({ sid, alias: null })
  // A wake=true、B wake=false（夹心）、C wake=true。Redis seq 按 publish 顺序：A=1,B=2,C=3。
  await seedBroadcast(bcast('01A', 'A-wake', true))
  await seedBroadcast(bcast('01B', 'B-silent', false))
  await seedBroadcast(bcast('01C', 'C-wake', true))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id).sort(), ['01A', '01C'], '只推 wake=true 广播 A/C，不推 wake=false 的 B（防惊群）')
  assert.equal(await readRoomChanWatermark(sid, PROJECT_RID), 3, 'chan 水位推进到所有广播 max 的 _order（越过未推的 B），否则游标卡死')
})

t('pump：纯 wake=false 广播 → 一条不推，chan 水位仍推进到其 _order（水位与 wake 无关）', async () => {
  const sid = 'sid-silent'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await joinProjectRoom({ sid, alias: null })
  await seedBroadcast(bcast('01S', 'silent', false))
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'wake=false 广播不推（防惊群）')
  assert.equal(await readRoomChanWatermark(sid, PROJECT_RID), 1, 'chan 水位仍推进越过它的 _order（防卡死）')
})

// ── HIGH A3：逐条 await-resolve 后立即提交，任一 reject 停在其前、水位不越过、下轮重试不双显。 ──
t('pump 逐条提交：中间一条 reject → 停在其前，chan 水位只到前一条；下轮重试不双显', async () => {
  const sid = 'sid-reject'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await joinProjectRoom({ sid, alias: null })
  // 三条 wake:true 广播 A=1,B=2,C=3；B 推送 reject。
  await seedBroadcast(bcast('01A', 'A', true))
  await seedBroadcast(bcast('01B', 'B', true))
  await seedBroadcast(bcast('01C', 'C', true))
  const server = buildChannelServer()
  const sent = spyNotificationsRejecting(server, ['01B'])
  await pump(server, sid, 'amber-fox')
  // A resolve → 推+提交；B reject → 停（C 不再尝试本轮）。
  assert.deepEqual(sent.map((n) => n.params.meta.id), ['01A', '01B'], 'A 推成功、B 尝试即 reject、C 本轮不推')
  assert.equal(await readRoomChanWatermark(sid, PROJECT_RID), 1, '水位只推进到 A(_order=1)，不越过 reject 的 B')
  // 下一轮：传输恢复（全 resolve）。B、C 重试，A 不重推（水位已过）。
  const sent2 = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent2.map((n) => n.params.meta.id), ['01B', '01C'], '下轮只重试 B、C（A 不双显）')
  assert.equal(await readRoomChanWatermark(sid, PROJECT_RID), 3, '全 resolve 后水位推进到 C(_order=3)')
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

t('pump 初始化基线：join 把 chan 水位设为加入瞬间广播 max（不重放积压）', async () => {
  // 验 join 基线=加入瞬间项目室 max → pump 在水位已是 max 时不重推积压（B2：基线由 join 建，非 runChannel 重置）。
  const sid = 'sid-base'
  await writeSelf(sid, 'amber-fox'); ensureInbox('amber-fox')
  await seedBroadcast(bcast('01OLD', 'backlog', true)) // seq=1，在 join 前
  await joinProjectRoom({ sid, alias: null }) // 基线=加入瞬间 max=1 → 积压不回放
  const server = buildChannelServer()
  const sent = spyNotifications(server)
  await pump(server, sid, 'amber-fox')
  assert.equal(sent.length, 0, 'join 基线=max → 积压不重放')
  // join 后新到的 wake:true 广播应推。
  await seedBroadcast(bcast('01NEW', 'after-join', true)) // seq=2
  await pump(server, sid, 'amber-fox')
  assert.deepEqual(sent.map((n) => n.params.meta.id), ['01NEW'], 'join 后新广播推送')
  assert.equal(await readRoomChanWatermark(sid, PROJECT_RID), 2, '水位推进到新广播 _order')
})

// 源结构断言：channel-server 确实逐条 await-resolve 后提交（HIGH A3 命门），保持诚实。
t('源断言：pump 逐条 await pushOne 后再写水位/claim（非批量末尾一次）', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'channel-server.impl.mjs'),
    'utf8')
  assert.match(src, /await pushOne\(server, m\)/, '应逐条 await pushOne')
  assert.match(src, /rs\.writeChanWatermark\(sid, rid, roomHigh\.get\(rid\)\)/, '房间(含项目室=广播) resolve 后逐条写 chan 水位')
  assert.match(src, /claim\(sid,\s*m\.id,\s*true\)/, '私信 resolve 后 claim(expectWake=true)')
})

// ── 阶段 A2a：pump 触发从 fsWatch 迁到 Redis keyspace 通知（+ 短轮询兜底）。 ──

// keyspace 订阅建立后，新广播 publish 触发 onEvent（keyspace 通知路径）。
// keyspace 可能 timing-flaky → 用「事件触发或超时」的非脆弱等待 + 后续 publish 也触发以确认持续订阅。
t('keyspace：新广播 publish → subscribeKeyspace 的 onEvent 被触发', async () => {
  const sid = 'sid-ks-bcast'
  let hits = 0
  let resolveFirst
  const firstFired = new Promise((r) => { resolveFirst = r })
  const cleanup = await subscribeKeyspace(sid, () => { hits += 1; resolveFirst?.() })
  try {
    await seedBroadcast(bcast('01KSB', 'ks-bcast', true)) // ZADD msg:broadcast:z → keyspace 事件
    // 最长等 1.5s（keyspace 即时；超时则本环境 keyspace 不通，轮询兜底另测）。
    await Promise.race([firstFired, new Promise((r) => setTimeout(r, 1500))])
    assert.ok(hits >= 1, '新广播 publish 应触发 keyspace onEvent（CONFIG SET 成功时即时）')
  } finally {
    await cleanup()
  }
})

// keyspace 订阅本会话私信 new 流：新私信 publish 触发 onEvent。
t('keyspace：新私信 publish 到本 sid 信箱 → onEvent 被触发', async () => {
  const sid = 'sid-ks-dm'
  let hits = 0
  let resolveFirst
  const firstFired = new Promise((r) => { resolveFirst = r })
  const cleanup = await subscribeKeyspace(sid, () => { hits += 1; resolveFirst?.() })
  try {
    await seedInboxNew(sid, // ZADD msg:inbox:<sid>:new:z → keyspace 事件
      { id: '01KSD', ts: 't', from: 'jade-owl', to: 'amber-fox', body: 'ks-dm', reply_to: null, wake: true })
    await Promise.race([firstFired, new Promise((r) => setTimeout(r, 1500))])
    assert.ok(hits >= 1, '新私信 publish 应触发 keyspace onEvent')
  } finally {
    await cleanup()
  }
})

// cleanup 幂等且不抛（退订 + quit 专用 pub/sub 连接，勿泄漏）。
t('keyspace：cleanup 退订并断开，幂等可重复调用不抛', async () => {
  const cleanup = await subscribeKeyspace('sid-ks-clean', () => {})
  await cleanup()
  await cleanup() // 第二次幂等
  assert.ok(true, 'cleanup 重复调用不抛')
})

// 源结构断言：触发已从 fsWatch 迁到 Redis keyspace（防回归），短轮询兜底缩到 ~2s。
t('源断言：pump 触发用 Redis keyspace 订阅（无 fsWatch），轮询兜底 ~2s', () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'channel-server.impl.mjs'),
    'utf8')
  assert.doesNotMatch(src, /fsWatch|from 'node:fs'/, 'fsWatch 触发应已删除（Redis 单后端下 FS 目录永不写）')
  assert.match(src, /subscribeKeyspace\(sid,\s*debouncedPump\)/, 'runChannel 应用 keyspace 订阅触发 pump')
  assert.match(src, /keyspaceChannelPrefix\(\)/, '应经 keyspaceChannelPrefix() 订阅 keyspace 事件通道（db 从 URL 解析，无 __keyspace@0__ 硬编码）')
  assert.doesNotMatch(src, /__keyspace@0__/, 'db0 不再硬编码（应走 keyspaceChannelPrefix）')
  assert.match(src, /room:\*:z/, 'B2：广播=项目室 __project__，由单 pattern room:*:z 覆盖（无独立 msg:broadcast 订阅）')
  assert.match(src, /msg:inbox:\$\{sid\}:new:z/, '应订阅本会话私信 new 流 :z 键')
  assert.match(src, /configSet\('notify-keyspace-events'/, 'best-effort CONFIG SET 开启 keyspace 通知')
  assert.match(src, /\},\s*2000\)\.unref/, '短轮询兜底缩到 ~2000ms（原 30000）')
  assert.doesNotMatch(src, /,\s*30000\)/, '原 30s 轮询应已删除')
})

