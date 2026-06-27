import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMessageStore, getRoomStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { collectPending } from '../lib/deliver.mjs'
import { pump } from '../mcp/channel-server.impl.mjs'
import { manageRoom, addMember, removeMember, isRoomClosed, assertRid, PROJECT_RID } from '../lib/room.mjs'
import { gcRooms, gcDeadSessions } from '../lib/gc.mjs'
import { registerActive } from './helpers.mjs'

// B1 房间模型：4 工具 CRUD、成员增删 + presence、#room 寻址 + closed 拒发、房间单游标投递
// （投递游标统一：channel 唤醒门 + 捎带 wake:false、跨轨零重复、无 stranding）、join 不回放 + query 补读、房间 GC、rid 不可变/重名=操作已存在。
const NS = 'test-room'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const ms = () => getMessageStore()
const rs = () => getRoomStore()
// 房间单游标 read/write 经 RoomStore（投递游标重设计：chan/hook 双水位塌缩为一）。
const readRoomWatermark = (sid, rid) => rs().readWatermark(sid, rid)
const writeRoomWatermark = (sid, rid, order) => rs().writeWatermark(sid, rid, order)
// 假 channel server：捕获每条推送（pushOne 经 server.server.notification）。
function fakeServer(pushed, rejectIds = new Set()) {
  return { server: { notification: async ({ params }) => {
    const id = params?.meta?.id
    if (rejectIds.has(id)) throw new Error('rejected')
    pushed.push(id)
  } } }
}

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.CLAUDE_CODE_SESSION_ID = 's1'
  process.env.INTERCOM_ALIAS_TRIES = '1'
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
  delete process.env.INTERCOM_DIR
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

// ── rid 校验 ──
t('assertRid：合法/非法/保留 __project__', () => {
  assert.equal(assertRid('dev'), 'dev')
  assert.equal(assertRid('team-2'), 'team-2')
  assert.equal(assertRid(PROJECT_RID), PROJECT_RID)
  assert.throws(() => assertRid('#dev'), /非法房间名/)
  assert.throws(() => assertRid('-dev'), /非法房间名/) // 须字母数字起始
  assert.throws(() => assertRid('Dev'), /非法房间名/) // 大写禁
})

// ── 存储原语：注册/成员/meta ──
t('register/exists/listRooms + 成员集 of sid + 反向 room:member of rid', async () => {
  assert.equal(await rs().register('dev'), true) // 真新建
  assert.equal(await rs().register('dev'), false) // 已存在（原子判据，M1）
  assert.equal(await rs().exists('dev'), true)
  assert.equal(await rs().exists('nope'), false)
  assert.deepEqual(await rs().listRooms(), ['dev'])
  // addMemberWithBaseline 单 Lua：真新增同步写成员集 + 反向集 + 基线
  assert.deepEqual(await rs().addMemberWithBaseline('dev', 'sid-a'), { added: true, baseline: 0 }) // 真新增（空房基线=0）
  assert.deepEqual(await rs().addMemberWithBaseline('dev', 'sid-a'), { added: false, baseline: 0 }) // 已在内（不重写基线）
  assert.equal(await rs().memberCount('dev'), 1)
  assert.equal(await rs().isMember('dev', 'sid-a'), true)
  assert.deepEqual(await rs().memberRooms('sid-a'), ['dev'])
  assert.equal(await rs().removeMember('dev', 'sid-a'), true)
  assert.deepEqual(await rs().memberRooms('sid-a'), [])
})

// ── CRITICAL：addMemberWithBaseline 单 Lua 全原子（§2.7）──
t('addMemberWithBaseline：真新增写基线+反向、重复 add 不重写基线、空房基线=0、基线先于可见', async () => {
  await rs().register('dev')
  // 空房 → 基线=0、added=true
  const r1 = await rs().addMemberWithBaseline('dev', 's-x')
  assert.deepEqual(r1, { added: true, baseline: 0 }, '空房真新增：基线=0')
  // 基线写单游标（{order:0}）
  assert.equal(await rs().readWatermark('s-x', 'dev'), 0, '单游标基线=0')
  // 反向集（可见性标记）已置——基线先于可见在单 Lua 内天然原子
  assert.deepEqual(await rs().memberRooms('s-x'), ['dev'], '反向 room:member 已标可见')
  // 抬高房间 max（发两条室消息），再让另一会话加入 → 基线=当前 max（不回放）
  await rs().post('dev', { id: '01A', ts: new Date().toISOString(), from: 'x', to: '#dev', body: 'a' })
  await rs().post('dev', { id: '01B', ts: new Date().toISOString(), from: 'x', to: '#dev', body: 'b' })
  const max = await rs().maxId('dev')
  const r2 = await rs().addMemberWithBaseline('dev', 's-y')
  assert.equal(r2.added, true)
  assert.equal(r2.baseline, max, '非空房真新增：基线=当前 max')
  assert.equal(await rs().readWatermark('s-y', 'dev'), max)
  // 重复 add s-x：added=false，不重写基线（防覆盖已有成员的水位）。先把 s-x 水位推到 max
  await rs().writeWatermark('s-x', 'dev', max)
  const r3 = await rs().addMemberWithBaseline('dev', 's-x')
  assert.equal(r3.added, false, '重复 add 返 added=false')
  assert.equal(await rs().readWatermark('s-x', 'dev'), max, '重复 add 不重写基线（不回退到 0）')
})

// ── 成员 record（HASH payload）+ join_ts + SET→HASH 迁移 ──
t('memberRecords：真 add 的成员带 join_ts（非0 时间戳，单一来源 addMemberWithBaseline）', async () => {
  await rs().register('dev')
  await rs().addMemberWithBaseline('dev', 's-x')
  const recs = await rs().memberRecords('dev')
  assert.equal(recs.length, 1)
  assert.equal(recs[0].sid, 's-x')
  assert.ok(recs[0].join_ts > 0, 'addMemberWithBaseline 内部记真 join_ts')
})

t('members SET→HASH 迁移：种旧 SET → migrate → HASH 成员保全、join_ts=0、幂等', async () => {
  const c = await getRedisClient()
  const ns = redisPrefix()
  const mkey = `${ns}room:legacy:members`
  await rs().register('legacy')
  await c.sAdd(mkey, ['sid-a', 'sid-b']) // 种旧格式 SET
  assert.equal(await c.sendCommand(['TYPE', mkey]), 'set', '迁移前是 SET')
  const n = await rs().migrateMembersToHash()
  assert.ok(n >= 1, '至少迁移 legacy 一房')
  assert.equal(await c.sendCommand(['TYPE', mkey]), 'hash', 'SET→HASH 类型变更')
  const recs = await rs().memberRecords('legacy')
  assert.deepEqual(recs.map((r) => r.sid).sort(), ['sid-a', 'sid-b'], '成员保全')
  assert.ok(recs.every((r) => r.join_ts === 0), '迁移来的旧成员 join_ts=0（未知，展示「—」）')
  assert.equal(await rs().memberCount('legacy'), 2)
  assert.equal(await rs().isMember('legacy', 'sid-a'), true)
  // 幂等：重跑不改类型、不丢成员
  await rs().migrateMembersToHash()
  assert.equal(await c.sendCommand(['TYPE', mkey]), 'hash')
  assert.equal(await rs().memberCount('legacy'), 2)
})

t('purgeMemberSid 在未迁移 SET 上不 WRONGTYPE（守卫先迁移）：gcDeadSessions 先于 gcRooms 跑的首个成员 op', async () => {
  const c = await getRedisClient()
  const ns = redisPrefix()
  await rs().register('legacy')
  await c.sAdd(`${ns}room:legacy:members`, ['s-dead', 's-alive']) // 旧 SET
  await c.sAdd(`${ns}room:member:s-dead`, ['legacy']) // 反向索引
  // purge 是本实例首个成员 op → 守卫先迁移 legacy SET→HASH，再 hDel（不 WRONGTYPE、不抛）
  await rs().purgeMemberSid('s-dead')
  assert.equal(await c.sendCommand(['TYPE', `${ns}room:legacy:members`]), 'hash', '守卫已迁移 SET→HASH')
  assert.equal(await rs().isMember('legacy', 's-dead'), false, 's-dead 已移出')
  assert.equal(await rs().isMember('legacy', 's-alive'), true, 's-alive 保留')
})

// ── 投递游标重设计：单游标原子单调 max + 迁移回落 ──
t('advanceWatermark 原子 CAS：抢到返 true / 输返 false；低值不回退、null no-op（跨面去重原语）', async () => {
  await rs().register('dev')
  await rs().writeWatermark('s1', 'dev', 5)
  assert.equal(await rs().advanceWatermark('s1', 'dev', 3), false, '低值（≤cur）→ CAS 输、返 false（另一面已越过 → 该跳过不投）')
  assert.equal(await rs().readWatermark('s1', 'dev'), 5, '低值不回退')
  assert.equal(await rs().advanceWatermark('s1', 'dev', 8), true, '高值 → CAS 抢到、返 true（应投这条）')
  assert.equal(await rs().readWatermark('s1', 'dev'), 8, '高值前进')
  assert.equal(await rs().advanceWatermark('s1', 'dev', 8), false, '同值（=cur）→ CAS 输、返 false（已被认领，不双投）')
  assert.equal(await rs().advanceWatermark('s1', 'dev', null), false, 'null → no-op、返 false')
  assert.equal(await rs().readWatermark('s1', 'dev'), 8, 'null no-op 不动游标')
})

t('readWatermark 迁移回落：单键缺 → min(旧 chan, 旧 hook)，write-through 落单键、删旧对', async () => {
  const c = await getRedisClient()
  const ns = redisPrefix()
  const sid = 's-mig', rid = 'dev'
  // 直种旧双水位键（无新单键）：chan=7、hook=4
  await c.set(`${ns}room:cur:chan:${sid}:${rid}`, JSON.stringify({ order: 7 }))
  await c.set(`${ns}room:cur:hook:${sid}:${rid}`, JSON.stringify({ order: 4 }))
  // 读 → 回落 min(7,4)=4（保守、绝不漏投：min 以下两轨都已越过=必已投）
  assert.equal(await rs().readWatermark(sid, rid), 4, '回落 min(旧 chan, 旧 hook)')
  // write-through：新单键已落、旧对已删
  assert.equal(JSON.parse(await c.get(`${ns}room:cur:${sid}:${rid}`)).order, 4, '新单键已 write-through')
  assert.equal(await c.get(`${ns}room:cur:chan:${sid}:${rid}`), null, '旧 chan 键已删')
  assert.equal(await c.get(`${ns}room:cur:hook:${sid}:${rid}`), null, '旧 hook 键已删')
  // 两旧键皆缺 → null（视为未读全部，commit 经 advanceWatermark 自建单键自愈）
  assert.equal(await rs().readWatermark('s-none', rid), null, '无旧基线 → null（自愈）')
})

// ── manage_room：建房（创建者自动加入 + presence）、重名=操作已存在、改 description/closed ──
t('manage_room 建房：创建者自动加入 + 发 join presence + join 基线=max', async () => {
  await registerActive('amber-fox', 's1')
  // 先发一条广播抬高全局 seq，确保房间 max 基线非平凡
  const r = await handlers.manage_room({ room: 'dev', description: '开发讨论' })
  assert.match(r, /已创建房间 #dev/)
  const sid = 's1'
  assert.equal(await rs().isMember('dev', sid), true)
  // presence「amber-fox 加入房间」入室历史（wake:false）
  const hist = await rs().list('dev')
  assert.equal(hist.length, 1)
  assert.match(hist[0].body, /amber-fox 加入房间/)
  assert.equal(hist[0].wake, undefined) // wake:false（背景）
  // join 基线 = 加入瞬间房间 max（presence 发布在基线之后；创建者自己的 join presence 由 self-filter 跳过，不双显）。
  // 建房时房间空 → addMemberWithBaseline 空房基线=0（与 null 投递等价：seq≥1 恒 > 0）。
  assert.equal(await readRoomWatermark(sid, 'dev'), 0, 'join 基线=加入瞬间 max（建房时房间空→0）')
  // 创建者不会把自己的 join presence 当未读（self-filter）
  const { messages } = await collectPending(sid)
  assert.ok(!messages.some((m) => /amber-fox 加入房间/.test(m.body)), '创建者不收自己的 join presence')
})

t('manage_room 重名=操作已存在（不新建）+ 改 description + closed 关闭/重开', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.manage_room({ room: 'dev', description: 'v1' })
  const before = (await rs().list('dev')).length
  const r2 = await handlers.manage_room({ room: 'dev', description: 'v2' }) // 重名→更新
  assert.match(r2, /已更新/)
  assert.equal((await rs().meta('dev')).description, 'v2')
  assert.equal((await rs().list('dev')).length, before, '重名不重发 join presence')
  // closed 关闭
  const rc = await handlers.manage_room({ room: 'dev', closed: true })
  assert.match(rc, /已关闭/)
  assert.equal(await isRoomClosed('dev'), true)
  // 重开
  const ro = await handlers.manage_room({ room: 'dev', closed: false })
  assert.match(ro, /已重开/)
  assert.equal(await isRoomClosed('dev'), false)
})

// ── manage_room 成员增删（原 update_room_members 已并入）：invite/kick + presence；全开放；leave 离线者幂等 ──
t('manage_room add/remove：真增删发 presence、幂等', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  const r = await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  assert.match(r, /加入 jade-owl/)
  assert.equal(await rs().isMember('dev', 's2'), true)
  const hist = await rs().list('dev')
  assert.ok(hist.some((m) => /jade-owl 加入房间/.test(m.body)), 'add 发 join presence')
  // 重复 add → 无变更（幂等，不重发 presence）
  const before = hist.length
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  assert.equal((await rs().list('dev')).length, before)
  // remove → leave presence
  const rr = await handlers.manage_room({ room: 'dev', remove: ['jade-owl'] })
  assert.match(rr, /移出 jade-owl/)
  assert.ok((await rs().list('dev')).some((m) => /jade-owl 退出房间/.test(m.body)))
})

t('manage_room 合并：建房 + 成员一次原子完成（create + add 同调用）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  const r = await handlers.manage_room({ room: 'dev', description: 'd', add: ['jade-owl'] }) // 不存在→建 + 拉人，一次完成
  assert.match(r, /已创建房间 #dev/)
  assert.match(r, /加入 jade-owl/, '建房与拉人同一结果汇总')
  assert.equal(await rs().isMember('dev', 's1'), true, '创建者自动加入')
  assert.equal(await rs().isMember('dev', 's2'), true, 'add 的成员已入房')
})

t('manage_room：无描述建房被拒（成员-only 调用对不存在房间不再自动建空房）/ add 离线别名报错', async () => {
  await registerActive('amber-fox', 's1')
  // 房间不存在 + 无描述（仅 add）→ 报错「建房须带描述」，绝不自动建空房（堵 typo footgun，① 使「描述必填」成真）
  await assert.rejects(handlers.manage_room({ room: 'fresh', add: ['amber-fox'] }), /建房须带描述|描述/)
  assert.equal(await rs().exists('fresh'), false, '被拒后房间未建')
  // 带描述则建房 + 拉人一次完成
  const ok = await handlers.manage_room({ room: 'fresh', description: '新房', add: ['amber-fox'] })
  assert.match(ok, /已创建房间 #fresh/)
  assert.equal(await rs().isMember('fresh', 's1'), true)
  // add 解析不到的身份 → 报错（须可解析才能拉入）
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await assert.rejects(handlers.manage_room({ room: 'dev', add: ['ghost'] }), /不在线或不存在/)
})

t('manage_room：add 已在房者 → 结果区分「已在房中」、不报错、不重发 presence（④.3）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd', add: ['jade-owl'] })
  const before = (await rs().list('dev')).length
  const r = await handlers.manage_room({ room: 'dev', add: ['jade-owl'] }) // 重复 add
  assert.match(r, /jade-owl 已在房中/, '区分已在房中')
  assert.doesNotMatch(r, /加入 jade-owl/, '非真新增,不报「加入」')
  assert.equal((await rs().list('dev')).length, before, '不重发 join presence')
})

t('manage_room add 接受 sid / @ 前缀（身份输入）：等价别名', async () => {
  await registerActive('amber-fox', 's1'); await registerActive('jade-owl', 's2'); await registerActive('teal-lynx', 's3')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  // add by sid：s2 → jade-owl 入房（结果展示用别名）
  const r = await handlers.manage_room({ room: 'dev', add: ['s2'] })
  assert.match(r, /加入 jade-owl/, 'add by sid → 解析成别名展示')
  assert.equal(await rs().isMember('dev', 's2'), true)
  // add by @别名：teal-lynx 入房
  const r2 = await handlers.manage_room({ room: 'dev', add: ['@teal-lynx'] })
  assert.match(r2, /加入 teal-lynx/, 'add by @别名 → 剥 @ 等价')
  assert.equal(await rs().isMember('dev', 's3'), true)
  // remove by sid：s2 移出
  const rr = await handlers.manage_room({ room: 'dev', remove: ['s2'] })
  assert.match(rr, /移出 jade-owl/, 'remove by sid → 解析成别名展示')
})

// ── list_rooms（目录 + 成员档；含旧 query_room 折入的单房名册）──
t('list_rooms：名+描述+成员 M/N 在线+我是否在内；members 展开 + room 单房名册（含离线 + 加入时间）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: '开发' })
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  // 目录 none 档：M/N 在线计数
  const lr = await handlers.list_rooms()
  assert.match(lr, /#dev/)
  assert.match(lr, /开发/)
  assert.match(lr, /成员 \d+\/2 在线/, 'M/N 在线计数（②）')
  assert.match(lr, /\[我在内\]/) // s1 是成员
  // 目录 all 档：展开成员（缩进子列表 + 加入时间）
  const exp = await handlers.list_rooms({ members: 'all' })
  assert.match(exp, /amber-fox/); assert.match(exp, /jade-owl/)
  assert.match(exp, /加入/, '成员行显示加入时间')
  // room 单房名册（= 旧 query_room）：`## #dev 成员` + 每成员存活态
  const lm = await handlers.list_rooms({ room: 'dev' })
  assert.match(lm, /#dev 成员/)
  assert.match(lm, /amber-fox/); assert.match(lm, /jade-owl/)
  assert.match(lm, /（在线）|（离线）/) // 每成员标存活态
})

t('list_rooms 空态 / room 单房不存在报错', async () => {
  await registerActive('amber-fox', 's1')
  assert.match(await handlers.list_rooms(), /没有聊天室/)
  await assert.rejects(handlers.list_rooms({ room: 'nope' }), /不存在/)
})

t('list_rooms members 成本闸：目录房间过多 → 不逐房展开、给收窄尾注；room= 不受闸限', async () => {
  await registerActive('amber-fox', 's1')
  for (let i = 0; i < 9; i++) await handlers.manage_room({ room: `room${i}`, description: `d${i}` }) // 9 房 > 阈值 8
  const out = await handlers.list_rooms({ as: '__project__', members: 'all' })
  assert.match(out, /room=|收窄|房间较多/, '超阈值给收窄尾注')
  assert.doesNotMatch(out, /· 加入 /, '未逐房展开成员（无加入时间行）')
  const one = await handlers.list_rooms({ room: 'room0' }) // 单房不受成本闸
  assert.match(one, /#room0 成员/)
})

// ── list_rooms 视角过滤：as（留空=自己 / 别名=该同伴 / __project__=全部）+ search（rid/描述子串）──
const asSid = async (sid, fn) => { const prev = process.env.CLAUDE_CODE_SESSION_ID; process.env.CLAUDE_CODE_SESSION_ID = sid; try { return await fn() } finally { if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev } }
t('list_rooms as 视角：留空=我的房间 / 别名=该同伴的房间 / __project__=全部', async () => {
  await registerActive('amber-fox', 's1'); await registerActive('jade-owl', 's2')
  await asSid('s1', () => handlers.manage_room({ room: 'dev', description: '开发' })) // s1 建 → 自动加入
  await asSid('s2', () => handlers.manage_room({ room: 'ops', description: '运维' })) // s2 建 → s2 加入，s1 不在
  // 留空 = 自己（s1）：仅 dev
  const mine = await asSid('s1', () => handlers.list_rooms({}))
  assert.match(mine, /#dev/); assert.ok(!mine.includes('#ops'), '留空=我的房间，排除 ops')
  // as=自己别名：等价留空
  const meByAlias = await asSid('s1', () => handlers.list_rooms({ as: 'amber-fox' }))
  assert.match(meByAlias, /#dev/); assert.ok(!meByAlias.includes('#ops'))
  // as=同伴别名（jade-owl）：看该同伴加入的房间 → ops，不含 dev
  const peer = await asSid('s1', () => handlers.list_rooms({ as: 'jade-owl' }))
  assert.match(peer, /#ops/); assert.ok(!peer.includes('#dev'), 'as=同伴 → 该同伴的房间')
  // as=同伴 sid（s2）：与 as=别名等价（身份输入接受 sid）
  const peerBySid = await asSid('s1', () => handlers.list_rooms({ as: 's2' }))
  assert.match(peerBySid, /#ops/); assert.ok(!peerBySid.includes('#dev'), 'as=sid 与 as=别名等价')
  // as=@同伴别名 / @sid：@ 前缀剥除后等价
  assert.match(await asSid('s1', () => handlers.list_rooms({ as: '@jade-owl' })), /#ops/)
  assert.match(await asSid('s1', () => handlers.list_rooms({ as: '@s2' })), /#ops/)
  // as=__project__：全部房间
  const all = await asSid('s1', () => handlers.list_rooms({ as: '__project__' }))
  assert.match(all, /#dev/); assert.match(all, /#ops/)
})
t('list_rooms search：按 rid / 描述子串过滤（大小写不敏感），可与 as 叠加；无匹配 → 专门空态', async () => {
  await registerActive('amber-fox', 's1')
  await asSid('s1', () => handlers.manage_room({ room: 'dev', description: '开发频道' }))
  await asSid('s1', () => handlers.manage_room({ room: 'ops', description: '运维频道' }))
  // 全局 + rid 子串（大小写不敏感）
  const byRid = await asSid('s1', () => handlers.list_rooms({ as: '__project__', search: 'DE' }))
  assert.match(byRid, /#dev/); assert.ok(!byRid.includes('#ops'), 'rid 子串只命中 dev')
  // 全局 + 描述子串
  const byDesc = await asSid('s1', () => handlers.list_rooms({ as: '__project__', search: '运维' }))
  assert.match(byDesc, /#ops/); assert.ok(!byDesc.includes('#dev'), '描述子串只命中 ops')
  assert.match(await asSid('s1', () => handlers.list_rooms({ as: '__project__', search: 'zzz' })), /没有匹配/) // 有房间但 search 滤空
  await assert.rejects(asSid('s1', () => handlers.list_rooms({ as: 'no-such-peer' })), /未知身份/) // as=未知身份 → 报错（非静默空态）
})
t('list 我的房间区块：含我加入的房间（memberRooms 反向索引），未加入任何房间则整块略', async () => {
  await registerActive('amber-fox', 's1')
  const before = await asSid('s1', () => handlers.list({}))
  assert.ok(!before.includes('### 我的房间'), '无房间成员 → 略房间区块')
  await asSid('s1', () => handlers.manage_room({ room: 'dev', description: '开发' })) // 建房 → 自动加入
  const after = await asSid('s1', () => handlers.list({}))
  assert.match(after, /### 我的房间/)
  assert.match(after, /#dev/); assert.match(after, /开发/); assert.match(after, /成员 1/)
})

// ── #room 寻址 + closed 拒发 ──
t('send to="#dev" 发室消息；closed 拒发；不存在报错', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'hello room' })
  const hist = await rs().list('dev')
  assert.ok(hist.some((m) => m.body === 'hello room' && m.to === '#dev'))
  // 不存在
  await assert.rejects(sendMessage({ from: 'amber-fox', to: '#ghost', body: 'x' }), /不存在/)
  // closed 拒发
  await handlers.manage_room({ room: 'dev', closed: true })
  await assert.rejects(sendMessage({ from: 'amber-fox', to: '#dev', body: 'y' }), /已关闭/)
})

// ── 房间投递游标统一：channel 唤醒门（有 wake:true 才投并捎带 wake:false）、跨轨零重复、全 wake:false → no-op ──
t('channel 唤醒门：本轮有 wake:true → 投全部并捎带 wake:false 积压（piggyback），hook 不重投', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2') // s2 是收件成员
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  // jade-owl(s2) 视角：amber-fox 发两条——一条 wake:true、一条 wake:false
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'WAKE', wake: true })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'bg' }) // wake:false
  // channel pump（s2）：本轮有 wake:true → 投 WAKE 并捎带 wake:false 的 bg（piggyback）。
  // （join presence「jade-owl 加入房间」亦 wake:false、亦被捎带——故只断言含 WAKE/bg 且 bg 在 WAKE 后，不钉死全集。）
  const pushed = []
  await pump(fakeServer(pushed), 's2')
  const list = await rs().list('dev')
  const wakeMsg = list.find((m) => m.body === 'WAKE'); const bgMsg = list.find((m) => m.body === 'bg')
  assert.ok(pushed.includes(wakeMsg.id), 'channel 投 wake:true 室消息')
  assert.ok(pushed.includes(bgMsg.id), 'channel 捎带投 wake:false 的 bg（piggyback）')
  assert.ok(pushed.indexOf(wakeMsg.id) < pushed.indexOf(bgMsg.id), '按 _order 序投（wake:true 在前、捎带的 wake:false 在后）')
  // channel 已投并前进单游标 → 钩子不再扫到 → 跨轨零重复
  const { messages } = await collectPending('s2')
  const bodies = messages.map((m) => m.body)
  assert.ok(!bodies.includes('bg') && !bodies.includes('WAKE'), 'channel 已投 → hook 不重投（单游标跨轨零重复）')
})

t('channel 唤醒门：全 wake:false → channel no-op（不投/不前进游标），钩子补投、无 stranding', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'bg1' }) // wake:false
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'bg2' }) // wake:false
  // channel pump：本轮无 wake:true → 一条不投（不唤醒空闲 agent），且**不前进单游标**（否则钩子见 ≤游标→漏投）
  const pushed = []
  await pump(fakeServer(pushed), 's2')
  assert.deepEqual(pushed, [], '无 wake:true → channel no-op，一条不投')
  // 游标未前进 → 钩子补投两条 wake:false，无 stranding/无漏投
  const { messages, commit } = await collectPending('s2')
  const bodies = messages.map((m) => m.body).filter((b) => b.startsWith('bg'))
  assert.deepEqual(bodies.sort(), ['bg1', 'bg2'], 'channel no-op 未前进游标 → 钩子补投两条 wake:false')
  await commit()
  // 再投递无重复
  const again = (await collectPending('s2')).messages.map((m) => m.body)
  assert.ok(!again.includes('bg1') && !again.includes('bg2'), '提交后不重投')
})

// ── join 不回放 + query 补读 ──
t('加入不回放历史（基线=max），query(room:<rid>) 补读未 GC 历史', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'old1' })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'old2' })
  // jade-owl 后加入：基线=当前 max → 不回放 old1/old2
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  const { messages } = await collectPending('s2')
  assert.ok(!messages.some((m) => /old/.test(m.body)), '加入不回放历史')
  // query 补读历史
  process.env.CLAUDE_CODE_SESSION_ID = 's2'
  const q = await handlers.query({ channel: 'room:dev' })
  assert.match(q, /old1/)
  assert.match(q, /old2/)
  process.env.CLAUDE_CODE_SESSION_ID = 's1'
})

t('query(room:<rid>) 房间不存在报错', async () => {
  await registerActive('amber-fox', 's1')
  await assert.rejects(handlers.query({ channel: 'room:ghost' }), /不存在/)
})

// ── C1 防回放：基线先于可见性落盘——pump 看见房间时基线必非 null ──
t('C1：addMember 先写基线再标可见——pump 不回放 SADD→基线窗口历史', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'h1', wake: true })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'h2', wake: true })
  // jade-owl 加入：基线必在 member:rooms 可见前落盘
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  // 加入瞬间 pump：基线=加入前 max → 不回放 h1/h2
  const pushed = []
  await pump(fakeServer(pushed), 's2')
  const hist = await rs().list('dev')
  const h1 = hist.find((m) => m.body === 'h1'); const h2 = hist.find((m) => m.body === 'h2')
  assert.ok(!pushed.includes(h1.id) && !pushed.includes(h2.id), '加入不回放 pre-join wake:true 历史')
})

// ── M1 防重复建房：原子 SADD-returns-1 作真建者判据 ──
t('M1：并发 manage_room 建房只有一个 created、不重复发 join presence', async () => {
  await registerActive('amber-fox', 's1')
  const [a, b] = await Promise.all([
    handlers.manage_room({ room: 'dev', description: 'A' }),
    handlers.manage_room({ room: 'dev', description: 'B' }),
  ])
  const createdCount = [a, b].filter((r) => /已创建/.test(r)).length
  assert.equal(createdCount, 1, '只有一个 created:true')
  // 房间历史里 join presence 恰一条（创建者）
  const joins = (await rs().list('dev')).filter((m) => /加入房间/.test(m.body))
  assert.equal(joins.length, 1, '只发一条 join presence')
})

// ── L1：kick/leave 删水位键（不留孤儿）──
t('L1：removeMember 删本会话该房间双水位（无孤儿）', async () => {
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await handlers.manage_room({ room: 'dev', add: ['jade-owl'] })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'x' })
  await collectPending('s2').then((r) => r.commit()) // 推进 s2 hook 水位非 null
  await handlers.manage_room({ room: 'dev', remove: ['jade-owl'] })
  assert.equal(await readRoomWatermark('s2', 'dev'), null, 'remove 后单游标已删')
})

// ── 房间 GC：保留期下限 / 硬上限 / 活成员 ──
t('gcRooms：未过保留期下限 → 不清（即便水位越过）', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await sendMessage({ from: 'amber-fox', to: '#dev', body: 'fresh' })
  // 把 s1 两水位推到 max（已越过）
  const max = await rs().maxId('dev')
  await writeRoomWatermark('s1', 'dev', max)
  await writeRoomWatermark('s1', 'dev', max)
  await gcRooms(Date.now()) // 消息 ts=now → 未过 7 天下限
  assert.ok((await rs().list('dev')).length > 0, '未过保留期下限不清')
})

t('gcRooms：过保留期下限 + 活成员水位越过 → 清', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  // 手造一条 8 天前的室消息
  const old = { id: '01OLD', ts: new Date(Date.now() - 8 * 864e5).toISOString(), from: 'amber-fox', to: '#dev', body: 'stale' }
  await rs().post('dev', old)
  const max = await rs().maxId('dev')
  await writeRoomWatermark('s1', 'dev', max)
  await writeRoomWatermark('s1', 'dev', max)
  await gcRooms(Date.now())
  assert.ok(!(await rs().list('dev')).some((m) => m.id === '01OLD'), '过下限+水位越过 → 清')
})

t('gcRooms：过硬上限无条件清（即便水位未越过）', async () => {
  await registerActive('amber-fox', 's1')
  await handlers.manage_room({ room: 'dev', description: 'd' })
  const old = { id: '01ANCIENT', ts: new Date(Date.now() - 40 * 864e5).toISOString(), from: 'amber-fox', to: '#dev', body: 'ancient' }
  await rs().post('dev', old)
  // 水位停在 null（未读）→ 仅硬上限可清
  await gcRooms(Date.now())
  assert.ok(!(await rs().list('dev')).some((m) => m.id === '01ANCIENT'), '过硬上限无条件清')
})

t('gcRooms：只看活成员——死成员落后水位不 pin（过下限即清）', async () => {
  await registerActive('amber-fox', 's1') // 唯一活成员
  await handlers.manage_room({ room: 'dev', description: 'd' })
  await rs().addMemberWithBaseline('dev', 's-dead') // 死成员（无 liveness 记录）
  const old = { id: '01OLD2', ts: new Date(Date.now() - 8 * 864e5).toISOString(), from: 'amber-fox', to: '#dev', body: 's' }
  await rs().post('dev', old)
  const max = await rs().maxId('dev')
  await writeRoomWatermark('s1', 'dev', max) // 活成员越过
  await writeRoomWatermark('s1', 'dev', max)
  // s-dead 水位为 null，但它非活成员 → 不参与投票
  await gcRooms(Date.now())
  assert.ok(!(await rs().list('dev')).some((m) => m.id === '01OLD2'), '死成员不 pin')
})

// ── 死会话清理：roomcur + 成员条目 ──
t('gcDeadSessions：清死会话的 roomcur 水位 + 成员集条目 + member:rooms', async () => {
  await registerActive('amber-fox', 's1') // 活会话（保护注册表非空）
  await handlers.manage_room({ room: 'dev', description: 'd' })
  // 造一个死会话成员（addMemberWithBaseline 单 Lua：成员集 + 反向集 + 基线一气呵成）
  await rs().addMemberWithBaseline('dev', 's-dead')
  await writeRoomWatermark('s-dead', 'dev', 5)
  // 给 s-dead 一条过期 liveness 记录使其被 gc 判 DEAD
  const { writeSelf } = await import('../lib/identity.mjs')
  await writeSelf('s-dead', 'ghost-cat')
  // 阶段2：beat_ts 拆独立子键 → 倒拨 beat 子键到 40 天前，使 gc 经 listFresh 判 DEAD+逾期。
  const cDead = await getRedisClient()
  await cDead.set(`${redisPrefix()}session:self:s-dead:beat`, String(Date.now() - 40 * 864e5))
  await gcDeadSessions(Date.now(), 1, 's1') // retention=1ms → s-dead 逾期
  assert.equal(await rs().isMember('dev', 's-dead'), false, '死会话移出成员集')
  assert.deepEqual(await rs().memberRooms('s-dead'), [], 'member:rooms 清空')
  assert.equal(await readRoomWatermark('s-dead', 'dev'), null, 'roomcur 水位清')
})
