import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers, buildServer } from '../mcp/intercom-server.impl.mjs'
import { getMessageStore, __resetStores, getRoomStore, getAliasStore, getSessionStore } from '../lib/storage/index.mjs'
import { PROJECT_RID } from '../lib/room.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive, joinProject, seedSelfWithBeat } from './helpers.mjs'
import { releaseAlias, claimAlias } from '../lib/alias-claim.mjs'
import { shortRef } from '../lib/store.mjs'
import { collectPending } from '../lib/deliver.mjs'
import { noPeers, noMessages } from '../lib/messages.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

// 阶段1 Redis 单后端：消息/self/status 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-mcp-server'

// 顶层探测：Redis 不可达则整套 SKIP（与 redis-* 契约同惯例，无 Redis 环境 npm test 仍绿）。
let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 经 Redis 消息端口播种（信箱按 sid keyed，§2.1：seedInboxNew/listInbox* 首参为收件会话 sid）。
const seedBroadcast = (m) => getRoomStore().post(PROJECT_RID, m)
const seedInboxNew = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)
// 经 Redis 消息端口读断言（替代裸 FS listMessages）。
const listBroadcast = () => getRoomStore().list(PROJECT_RID)
const listInboxNew = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })
const listInboxCur = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'cur' })

// send/status/lock 不再收 from：服务器从注入的 CLAUDE_CODE_SESSION_ID 经 resolveAlias 解析 .self 别名后回填。
// 故发方测试须 (1) 设 sid（下为 's1'），(2) registerActive(别名, 's1') 建 sid→别名映射使首试命中。
// INTERCOM_ALIAS_TRIES/GAP=1：未注册时不空轮询 10s（错误路径用例靠它快速返回 null）。
beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  process.env.CLAUDE_CODE_SESSION_ID = 's1'
  process.env.INTERCOM_ALIAS_TRIES = '1'
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.INTERCOM_ALIAS_TRIES
  delete process.env.INTERCOM_ALIAS_GAP_MS
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
t('send 广播写文件', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.send({ to: 'broadcast', message: 'hi' }), /已发送/)
  const rows = await listBroadcast()
  assert.equal(rows.length, 1); assert.equal(rows[0].body, 'hi'); assert.ok(rows[0].id)
  assert.equal(rows[0].from, 'amber-fox', 'from 由服务器从 sid 解析回填')
})
t('send 点对点校验在线并写 inbox/new', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  const out = await handlers.send({ to: 'jade-owl', message: '私信' })
  assert.equal((await listInboxNew('s2'))[0].body, '私信') // 信箱按收件 sid（jade-owl→s2）
  assert.match(out, /在线/, '在线投递回执标注对方在线态')
})
t('send 解析到但离线的同伴 → 投递成功（写信箱）、回执标离线', async () => {
  await registerActive('amber-fox', 's1') // 发送者在线
  // jade-owl 别名可解析（claim）但其会话 s2 beat 陈旧 → 离线（不在 onlineAliases，但 resolveIdentity 仍解析）。
  await claimAlias('jade-owl', 's2')
  await seedSelfWithBeat('s2', { alias: 'jade-owl', session_id: 's2', ts: new Date().toISOString() }, 1000)
  const out = await handlers.send({ to: 'jade-owl', message: '私信' })
  assert.match(out, /离线/, '回执标注对方离线')
  assert.match(out, /id=/, '已投递 → 回执含 id')
  assert.equal((await listInboxNew('s2'))[0]?.body, '私信', '仍写信箱（待其活动/恢复时送达，不丢）')
})
t('广播回执带 <online>/<count> 在线计数（在线<总数 当有成员离线）', async () => {
  await registerActive('amber-fox', 's1') // 在线成员
  await joinProject('s1', 'amber-fox')
  // jade-owl 加入项目室但离线（陈旧 beat）→ 计入 count、不计入 online。
  await claimAlias('jade-owl', 's2')
  await seedSelfWithBeat('s2', { alias: 'jade-owl', session_id: 's2', ts: new Date().toISOString() }, 1000)
  await joinProject('s2', 'jade-owl')
  const bc = await handlers.send({ to: 'broadcast', message: 'hi' })
  assert.match(bc, /1\/2 在线/, '2 成员、1 在线 → 1/2')
})
t('send 别名回收后投递到当前持有者 sid（§2.1 alias→sid 路由）', async () => {
  // jade-owl 别名先由 s2-old 持有、释放后由 s2-new 回收；send 解析为当前持有者 sid，投到其信箱、不投旧 sid。
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2-old')
  await releaseAlias('jade-owl', 's2-old')      // 旧持有者释放别名认领
  await registerActive('jade-owl', 's2-new')    // 新会话回收复用 jade-owl（claim 改指 s2-new）
  await handlers.send({ to: 'jade-owl', message: '给当前持有者' })
  assert.equal((await listInboxNew('s2-new'))[0]?.body, '给当前持有者', '投递到当前持有者 sid')
  assert.equal((await listInboxNew('s2-old')).length, 0, '旧 sid 信箱不收（已非持有者）')
})
t('send 目标不在线报错', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: 'ghost', message: 'x' }), /不在线|不存在/)
})
t('send 会话别名未就绪时自愈注册（不再抛「尚未就绪」）', async () => {
  // 不预先注册 s1 的 .self → 旧行为 resolveAlias 返回 null、抛 channelAliasNotReady。
  // 新行为（CRITICAL 修复）：resolveAlias 自愈注册 s1，send 成功。
  const out = await handlers.send({ to: 'broadcast', message: 'x' })
  assert.match(out, /已发送/, 'send 经自愈注册后成功')
  // 自愈副作用：s1 已注册（self 记录 + 加入项目室）。
  const { readSelf } = await import('../lib/identity.mjs')
  assert.match((await readSelf('s1'))?.alias ?? '', /^[a-z0-9-]+$/, 's1 自愈写入 self 别名')
  assert.equal(await getRoomStore().isMember(PROJECT_RID, 's1'), true, 's1 自愈加入项目室')
})
t('send 默认不限 body 长度（信任）；设 MESSAGE_MAX_CHARS 后过长被拒', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.send({ to: 'broadcast', message: 'x'.repeat(50000) }), /已发送/)
  process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS = '100'
  try {
    await assert.rejects(() => handlers.send({ to: 'broadcast', message: 'x'.repeat(101) }), /过长|精简|拆分/)
    assert.match(await handlers.send({ to: 'broadcast', message: 'x'.repeat(100) }), /已发送/)
  } finally {
    delete process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS
  }
})
t('send 拒绝自发自收（to===from）', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: 'amber-fox', message: 'x' }), /自己|self|自发自收/)
})
t('status 默认不限长度（信任）；设 STATUS_MAX_CHARS 后过长被拒', async () => {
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
t('send 广播限频：设 BROADCAST_MIN_INTERVAL 后过频被拒；点对点不受限', async () => {
  await registerActive('amber-fox', 's1')
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '60'
  try {
    assert.match(await handlers.send({ to: 'broadcast', message: '一' }), /已发送/)
    await assert.rejects(() => handlers.send({ to: 'broadcast', message: '二' }), /过于频繁|等/)
    await registerActive('jade-owl', 's2') // 点对点不受广播限频影响
    assert.match(await handlers.send({ to: 'jade-owl', message: '私' }), /jade-owl/)
  } finally {
    delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL
  }
})
t('send 广播默认不限频', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.send({ to: 'broadcast', message: '1' })
  assert.match(await handlers.send({ to: 'broadcast', message: '2' }), /已发送/)
})
t('status 更新后 list 呈现', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.status({ text: '正在写测试' })
  const t = await handlers.list({})
  assert.match(t, /amber-fox/); assert.match(t, /正在写测试/)
})
t('list 显示状态新鲜度+绝对时间+当前时间锚点', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.status({ text: '改 auth' })
  const t = await handlers.list({})
  assert.match(t, /^## .+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/m, '带 markdown 顶层标题 + 当前时间锚点（时间戳格式是契约；标题措辞不钉）')
  assert.match(t, /\*\*amber-fox\*\* — 改 auth _\(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\)_/, '绝对时间（含全年份，行内 _(…)_）')
})
t('list 对无状态同伴不加新鲜度后缀', async () => {
  await registerActive('jade-owl', 's2')
  const t = await handlers.list({})
  assert.match(t, /\*\*jade-owl\*\* — （无任务简述）/)
  assert.doesNotMatch(t, /（无任务简述） _\(/)
})
t('list 在注册表疑似格式失效时给出降级提示', async () => {
  const sdir = join(process.env.CLAUDE_CONFIG_DIR, 'sessions')
  mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, 'weird.json'), JSON.stringify({ nope: 1 })) // 无合规记录
  const t = await handlers.list({})
  assert.match(t, /失效|更新.*插件/)
  assert.match(t, /收发不受影响|不受影响/)
})
// ── list 待处理消息区块（Phase 2：只读、不动游标；空则整块略）。──
const nowIso = () => new Date().toISOString()
t('list 待处理区块：未读私信/房间计数 + 期待回应数 + 最近 3 条带 #短号', async () => {
  await registerActive('amber-fox', 's1')
  await joinProject('s1') // s1 入项目室 → 收广播未读
  // 2 私信（其中 1 期待回应）+ 2 广播（他人 s2 发）。全局 seq：DMa=1,DMb=2,BCa=3,BCb=4。
  await seedInboxNew('s1', { id: '01DMa', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'amber-fox', body: '看下 PR', reply_to: null, expects_reply: true })
  await seedInboxNew('s1', { id: '01DMb', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'amber-fox', body: '另一条', reply_to: null })
  await seedBroadcast({ id: '01BCa', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'broadcast', body: '广播甲', reply_to: null })
  await seedBroadcast({ id: '01BCb', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'broadcast', body: '广播乙', reply_to: null })
  const out = await handlers.list({})
  assert.match(out, /### 待处理消息/, '出待处理区块')
  assert.match(out, /未读私信 2 · 未读房间 2（其中 1 条期待回应）/, '分项计数 + 期待回应数（只数 expects_reply flag）')
  // 最近 3 条 = _order 最高 3（广播乙=4、广播甲=3、另一条=2）；最旧「看下 PR」(=1) 被截断不显。
  assert.match(out, /\[#\S+ jade-owl→.+\] 广播乙/, '最近条经 queryLine 渲染、带 #短号（便于和自动投递对账判重复）')
  assert.match(out, /广播甲/); assert.match(out, /另一条/)
  assert.doesNotMatch(out, /看下 PR/, '最近上限 3：最旧一条被截断')
})
t('list 待处理：无未读 → 整块略', async () => {
  await registerActive('amber-fox', 's1')
  await joinProject('s1')
  assert.doesNotMatch(await handlers.list({}), /待处理消息/, '无未读 → 不出待处理块（与锁/房间块同样空则略）')
})
t('list 待处理只读：连调 byte 一致 + 不动游标 + 随后 collectPending 仍投全部', async () => {
  await registerActive('amber-fox', 's1')
  await joinProject('s1')
  await seedInboxNew('s1', { id: '01RO', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'amber-fox', body: '只读私信', reply_to: null })
  await seedBroadcast({ id: '01ROB', ts: nowIso(), from: 'jade-owl', from_sid: 's2', to: 'broadcast', body: '只读广播', reply_to: null })
  const a = await handlers.list({}); const b = await handlers.list({})
  assert.equal(a, b, 'list 连调 byte 一致（只读、不动游标）')
  assert.match(a, /待处理消息/)
  assert.equal((await listInboxNew('s1')).length, 1, '私信仍在 new（list 不 claim）')
  assert.equal((await listInboxCur('s1')).length, 0, 'cur 仍空（未消费）')
  // list 未消费 → 随后真投递（hook 路径）仍能投全部
  const { messages } = await collectPending('s1')
  const bodies = messages.map((m) => m.body)
  assert.ok(bodies.includes('只读私信') && bodies.includes('只读广播'), 'collectPending 仍投全部（list 是观测、未消费游标）')
})
t('query 按渠道定界：broadcast 只出广播 / inbox 只出私信，且只读不移动', async () => {
  // 经 Redis 消息端口播种。信箱按 sid keyed（§2.1）：amber-fox 经 registerActive 建 claim（amber-fox→s1），
  // query(as:'amber-fox') 解析其当前 sid s1 → 读 inbox:s1，故 seed 也按 s1。
  await registerActive('amber-fox', 's1')
  await seedBroadcast({ id: '01A', ts: 't', from: 'jade-owl', to: 'broadcast', body: '广播1', reply_to: null })
  await seedInboxNew('s1', { id: '01B', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '私信1', reply_to: null })
  // broadcast 渠道：只读广播
  const onlyBroadcast = await handlers.query({ channel: 'broadcast' })
  assert.match(onlyBroadcast, /广播1/)
  assert.doesNotMatch(onlyBroadcast, /私信1/)
  // inbox 渠道（带 as）：只读私信
  const inbox = await handlers.query({ channel: 'inbox', as: 'amber-fox' })
  assert.match(inbox, /私信1/)
  assert.doesNotMatch(inbox, /广播1/)
  // 只读不移动：私信仍在 new，cur 为空
  assert.equal((await listInboxNew('s1')).length, 1)
  assert.equal((await listInboxCur('s1')).length, 0)
})
t('query 显示消息绝对时间（含全年份）+ 当前时间锚点', async () => {
  const fresh = new Date().toISOString()
  await seedBroadcast({ id: '01Z', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '新鲜广播', reply_to: null })
  const t = await handlers.query({ channel: 'broadcast' })
  assert.match(t, /^## .+ · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/m, '带 markdown 顶层标题 + 当前时间锚点')
  assert.match(t, /新鲜广播/)
  assert.match(t, /· \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, '绝对时间（含全年份）')
})
t('query 显示 #编号与回复标记（线程化）', async () => {
  const fresh = new Date().toISOString()
  await seedBroadcast({ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  await seedBroadcast({ id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  const t = await handlers.query({ channel: 'broadcast' })
  assert.match(t, /#234567/, '原帖应有自身短号')
  assert.match(t, /↩#234567/, '回帖应标注回复了 #234567')
})
t('query 时间区间过滤：since/until 闭区间 + 非法串/逆序报错', async () => {
  await seedBroadcast({ id: '01T1', ts: '2026-06-20T10:00:00Z', from: 'jade-owl', to: 'broadcast', body: '太早了', reply_to: null })
  await seedBroadcast({ id: '01T2', ts: '2026-06-25T10:00:00Z', from: 'jade-owl', to: 'broadcast', body: '区间内', reply_to: null })
  await seedBroadcast({ id: '01T3', ts: '2026-06-30T10:00:00Z', from: 'jade-owl', to: 'broadcast', body: '太晚了', reply_to: null })
  // since+until 闭区间（用带 Z 的绝对时间，断言不依赖测试机时区）
  const win = await handlers.query({ channel: 'broadcast', since: '2026-06-24T00:00:00Z', until: '2026-06-26T00:00:00Z' })
  assert.match(win, /区间内/)
  assert.doesNotMatch(win, /太早了/)
  assert.doesNotMatch(win, /太晚了/)
  // 仅 since
  const fromOnly = await handlers.query({ channel: 'broadcast', since: '2026-06-26T00:00:00Z' })
  assert.match(fromOnly, /太晚了/)
  assert.doesNotMatch(fromOnly, /区间内/)
  // 非法时间串报错
  await assert.rejects(() => handlers.query({ channel: 'broadcast', since: 'not-a-date' }), /无法解析|ISO/)
  // 下界晚于上界报错
  await assert.rejects(() => handlers.query({ channel: 'broadcast', since: '2026-06-26', until: '2026-06-24' }), /晚于|下界/)
})
t('安全：query 的 as 含路径穿越被拒（charset 守卫 → 不当 key、未知身份报错）', async () => {
  await assert.rejects(() => handlers.query({ channel: 'broadcast', as: '../../../../etc/x' }), /未知身份/)
})
t('安全：send 的 to 含路径穿越被拒（charset 守卫 → 不当 key、目标不存在报错）', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.send({ to: '../../../tmp/evil', message: 'x' }), /不在线或不存在/)
})
t('懒创建：list/query 空项目不抛错；send 自建落盘', async () => {
  assert.ok((await handlers.list({})).includes(noPeers()), 'list 空项目不抛错、同伴区块走空态文案')
  await registerActive('amber-fox', 's1') // 建视角/发方 sid→别名映射（query as 须为已知身份）
  assert.equal(await handlers.query({ channel: 'inbox', as: 'amber-fox' }), noMessages()) // 已知身份的空信箱 → 不抛、noMessages
  await handlers.send({ to: 'broadcast', message: 'hi' })
  assert.equal((await listBroadcast())[0].body, 'hi')
})
t('buildServer 注册全部工具并经 MCP 协议可调用', async () => {
  await registerActive('amber-fox', 's1')
  const server = buildServer()
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0' })
  await Promise.all([server.connect(serverT), client.connect(clientT)])
  const { tools } = await client.listTools()
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['list', 'list_rooms', 'lock', 'manage_room', 'query', 'release', 'send', 'status', 'takeover'])
  const res = await client.callTool({ name: 'send', arguments: { to: 'broadcast', message: 'hi-mcp' } })
  assert.match(res.content[0].text, /已发送/)
  assert.equal((await listBroadcast())[0].body, 'hi-mcp')
  await client.close()
})

// ── Phase 3（takeover）：handler 接线（身份解析 + 回执 + 重路由 + 报错） ──
t('takeover handler：接管离线持有名 → 回执 + aliases 改指 + names + send 重路由到接管者', async () => {
  await registerActive('amber-fox', 's1')          // 发起者，在线
  await registerActive('boss', 's2')                // 接管目标（第三方），在线
  await claimAlias('worker', 'sW')                  // worker 由 sW 持有
  await seedSelfWithBeat('sW', { alias: 'worker', session_id: 'sW', ts: new Date().toISOString() }, 1000) // sW 离线
  const out = await handlers.takeover({ alias: 'worker', to: 'boss', force: true })
  assert.match(out, /worker/); assert.match(out, /接管|认领/)
  assert.equal(await getAliasStore().sidForAlias('worker'), 's2', 'aliases 改指 s2(boss)')
  assert.equal((await getSessionStore().getNames('s2'))['worker'].source, 'transferred') // 发起者 s1 ≠ to s2
  assert.equal((await getSessionStore().getNames('s2'))['worker'].by, 's1')
  // 重路由：s1 send(to=worker) 现进 s2 信箱（s1≠s2，非自发自收）
  const sOut = await handlers.send({ to: 'worker', message: '给被接管的名' })
  assert.match(sOut, /在线/, 'send 到被接管名 → 按持有者 sid 判在线（接管者 s2 在线）')
  assert.equal((await listInboxNew('s2')).at(-1)?.body, '给被接管的名', 'send(to=worker) 路由到接管者 s2')
})
t('takeover handler：目标离线 → 报错 takeoverToOffline', async () => {
  await registerActive('amber-fox', 's1')
  await claimAlias('worker', 'sW')
  await seedSelfWithBeat('sW', { alias: 'worker', session_id: 'sW', ts: new Date().toISOString() }, 1000)
  // to=一个离线会话
  await claimAlias('ghost-boss', 'sG')
  await seedSelfWithBeat('sG', { alias: 'ghost-boss', session_id: 'sG', ts: new Date().toISOString() }, 1000)
  await assert.rejects(() => handlers.takeover({ alias: 'worker', to: 'ghost-boss', force: true }), /不在线|黑洞/)
})
t('takeover handler：持有者在线 → 报错 takeoverHolderActive', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('worker', 'sW')             // sW 在线持有 worker
  await assert.rejects(() => handlers.takeover({ alias: 'worker', to: 'amber-fox', force: true }), /在线|宽限|force/)
})

// ── Phase 6：send.from / status.primary / 持名上限 / release ──
async function giveName(sid, name) { // 给 sid 追加一个自有名(claim + names HASH)
  await claimAlias(name, sid)
  await getSessionStore().setName(sid, name, { acquired_ts: 't', source: 'taken', by: sid, version: (await getAliasStore().read(name)).version })
}
t('send.from：以自有名发送（广播 from 改为该名）；非自有 → 报错', async () => {
  await registerActive('amber-fox', 's1')
  await giveName('s1', 'second-name')
  await handlers.send({ to: 'broadcast', message: 'hi', from: 'second-name' })
  assert.equal((await listBroadcast()).at(-1).from, 'second-name', '广播 from 用指定自有名')
  await assert.rejects(() => handlers.send({ to: 'broadcast', message: 'x', from: 'not-mine' }), /不是你持有/)
})
t('send reply 未给 from → 默认被回复消息当初投给的那个自有名', async () => {
  await registerActive('amber-fox', 's1')
  await giveName('s1', 'role-x')
  await registerActive('jade-owl', 's2')
  // s1 收到一条投给 role-x 的消息（模拟别人发给 role-x → 进 s1 信箱）
  const m = { id: '01ABCDEF0123456789ABCDEFGH', ts: new Date().toISOString(), from: 'jade-owl', from_sid: 's2', to: 'role-x', body: '任务' }
  await seedInboxNew('s1', m)
  // s1 回复它（不给 from）→ 默认以 role-x 发
  await handlers.send({ to: 'jade-owl', message: '回复', reply_to: shortRef(m.id) })
  assert.equal((await listInboxNew('s2')).at(-1).from, 'role-x', 'reply 默认以被回复消息的 .to(role-x) 发')
})
t('status.primary：把主名设为自有名；非自有 → 报错', async () => {
  await registerActive('amber-fox', 's1')
  await giveName('s1', 'promoted')
  await handlers.status({ primary: 'promoted' })
  assert.equal((await getSessionStore().readSelf('s1')).alias, 'promoted', 'self.alias 改为 promoted')
  await assert.rejects(() => handlers.status({ primary: 'not-mine' }), /不是你持有/)
})
t('持名上限：无 force 接管第 5 名 → 拒；force → 成功', async () => {
  await registerActive('boss', 'sB')
  for (const n of ['n1', 'n2', 'n3']) await giveName('sB', n) // boss 已持 4 名(主名 boss + 3)
  await claimAlias('worker', 'sW')
  await seedSelfWithBeat('sW', { alias: 'worker', session_id: 'sW', ts: new Date().toISOString() }, 1000)
  await registerActive('amber-fox', 's1')
  await assert.rejects(() => handlers.takeover({ alias: 'worker', to: 'boss', force: false }), /上限|release|force/)
  assert.match(await handlers.takeover({ alias: 'worker', to: 'boss', force: true }), /接管|认领/, 'force 越上限')
})
t('release：放弃自有名 → aliases 释放 + names HDEL；非自有 → 报错', async () => {
  await registerActive('amber-fox', 's1')
  await giveName('s1', 'giveaway')
  assert.match(await handlers.release({ alias: 'giveaway' }), /已释放/)
  assert.equal(await getAliasStore().sidForAlias('giveaway'), null, 'aliases 认领已释放')
  assert.ok(!(await getSessionStore().getNames('s1'))['giveaway'], 'names HDEL')
  await assert.rejects(() => handlers.release({ alias: 'not-mine' }), /并不持有/)
})
t('release 主名 → 换用幸存名为主名', async () => {
  await registerActive('amber-fox', 's1')
  // registerActive 不填 names HASH（registerSession 才填）→ 测试里手动把主名入册，模拟正常注册态。
  await getSessionStore().setName('s1', 'amber-fox', { acquired_ts: 't', source: 'system', by: 's1', version: (await getAliasStore().read('amber-fox')).version })
  await giveName('s1', 'backup')
  await handlers.release({ alias: 'amber-fox' }) // 释放主名
  assert.equal((await getSessionStore().readSelf('s1')).alias, 'backup', '主名换为幸存名 backup')
})
t('status.primary 不抹掉已设状态（RMW，审查 HIGH 修复）', async () => {
  await registerActive('amber-fox', 's1')
  await giveName('s1', 'newname')
  await handlers.status({ text: '正在做重要任务 X' })
  await handlers.status({ primary: 'newname' }) // 只设主名、不带 text
  const s = await getSessionStore().getStatus('s1')
  assert.equal(s?.text, '正在做重要任务 X', '设主名不抹掉状态文本')
  assert.equal((await getSessionStore().readSelf('s1')).alias, 'newname', '主名已改')
})
t('release 唯一名 → 分配新名（不重 grab 旧名，审查 NOTE 修复）', async () => {
  await registerActive('solo', 's1')
  await getSessionStore().setName('s1', 'solo', { acquired_ts: 't', source: 'system', by: 's1', version: (await getAliasStore().read('solo')).version })
  await handlers.release({ alias: 'solo' }) // 释放唯一名
  const newName = (await getSessionStore().readSelf('s1')).alias
  assert.notEqual(newName, 'solo', '释放唯一名 → 换了新名（非把 solo grab 回来）')
  assert.match(newName, /^[a-z]+-[a-z]+(-\d+)?$/, '新名是系统生成')
  assert.equal(await getAliasStore().sidForAlias('solo'), null, 'solo 真被释放(空)')
})
