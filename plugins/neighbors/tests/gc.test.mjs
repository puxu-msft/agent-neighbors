import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gc, gcBroadcast, gcInboxCur, gcDeadSessions, gcAliasClaims } from '../lib/gc.mjs'
import { writeChanWatermark, writeHookWatermark } from '../lib/cursor.mjs'
import { writeSelf } from '../lib/identity.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'
import { getKvStore, getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { kvKey } from '../lib/storage/keys.mjs'
import { setStatus } from '../lib/status.mjs'
import { bumpChain } from '../lib/contchain.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 阶段1 Redis 单后端：self/cursor/cont/status/inbox/广播全经 Redis 端口播种，断言经 KV/MessageStore（非 FS 路径）。
// 独立 namespace 隔离键空间，每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-gc'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// store 助手（信箱按 sid keyed，§2.1：pubInbox/listInbox 的首参为 sid）
const pubB = (m) => getMessageStore().publish({ kind: 'broadcast' }, m)
const listB = () => getMessageStore().list({ kind: 'broadcast' })
const pubInbox = (sid, box, m) => getMessageStore().publish({ kind: 'inbox', sid, box }, m)
const listInbox = (sid, box) => getMessageStore().list({ kind: 'inbox', sid, box })
const kvGet = (ns, id) => getKvStore().get({ ns, id })
const kvHas = async (ns, id) => (await kvGet(ns, id)) !== null
// 广播双水位（channel-centric A1）：gcBroadcast 取 min(chan,hook)。测试意图「会话读到 _order=X」
// ⟺ 两水位都到 X → 本助手把 chan 与 hook 都写到同值（单写者隔离不妨碍同测试两键各写一次）。
const writeCursor = async (sid, c) => { await writeChanWatermark(sid, c); await writeHookWatermark(sid, c) }

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
const bmsg = (id) => ({ id, ts: 't', from: 'x', to: 'broadcast', body: 'b', reply_to: null })

t('gcBroadcast 删除所有活跃会话已读过的广播，保留未读', async () => {
  for (const id of ['01A', '01B', '01C']) await pubB(bmsg(id))
  await registerActive('amber-fox', 's1')
  await registerActive('jade-owl', 's2')
  // _order 是 store 令牌（Redis=seq）；用 list 取实际令牌设游标（不假定 id===_order）。
  const ord = (await listB()).reduce((acc, m) => (acc[m.id] = m._order, acc), {})
  await writeCursor('s1', { broadcast: ord['01B'] }) // 读到 01B
  await writeCursor('s2', { broadcast: ord['01C'] }) // 读到 01C
  await gcBroadcast() // watermark = min(01B,01C) = 01B → 删 01A,01B 留 01C
  assert.deepEqual((await listB()).map((m) => m.id), ['01C'])
})
t('gcBroadcast 任一活跃会话游标为 null 则不删', async () => {
  for (const id of ['01A', '01B']) await pubB(bmsg(id))
  await registerActive('amber-fox', 's1'); await writeCursor('s1', { broadcast: null })
  await gcBroadcast()
  assert.equal((await listB()).length, 2)
})
t('gcBroadcast 无活跃会话则不删', async () => {
  for (const id of ['01A']) await pubB(bmsg(id))
  await gcBroadcast()
  assert.equal((await listB()).length, 1)
})
t('gcInboxCur 删除超过保留期的已读私信，保留新近的（按 content claimed_ts）', async () => {
  // 保留年龄按 CONTENT claimed_ts（now 可控），故 fixture 用内容戳模拟年龄。信箱按 sid keyed。
  const now = 1_000_000_000_000
  const oldTs = new Date(now - 10 * 24 * 3600 * 1000).toISOString() // 10 天前
  const newTs = new Date(now).toISOString()
  await pubInbox('sid-amber', 'cur', { id: '01OLD', ts: 't', from: 'y', to: 'amber-fox', body: 'old', reply_to: null, claimed_ts: oldTs })
  await pubInbox('sid-amber', 'cur', { id: '01NEW', ts: 't', from: 'y', to: 'amber-fox', body: 'new', reply_to: null, claimed_ts: newTs })
  await gcInboxCur(now, 7 * 24 * 3600 * 1000)  // 保留 7 天
  assert.deepEqual((await listInbox('sid-amber', 'cur')).map((m) => m.id), ['01NEW'])
})
t('gcInboxCur 缺 claimed_ts → 保守保留（不再 mtime 兜底）', async () => {
  await pubInbox('sid-amber', 'cur', { id: '01OLD', ts: 't', from: 'y', to: 'amber-fox', body: 'old', reply_to: null }) // 无 claimed_ts
  await gcInboxCur(1_000_000_000_000, 7 * 24 * 3600 * 1000)
  assert.deepEqual((await listInbox('sid-amber', 'cur')).map((m) => m.id), ['01OLD'], '缺 content-ts → 保留（不再按 mtime 回收）')
})
t('gc() 编排器：执行广播+cur GC 且永不抛出', async () => {
  for (const id of ['01A', '01B']) await pubB(bmsg(id))
  await registerActive('amber-fox', 's1')
  const ord = (await listB()).reduce((acc, m) => (acc[m.id] = m._order, acc), {})
  await writeCursor('s1', { broadcast: ord['01B'] })
  await assert.doesNotReject(() => gc(1_000_000_000_000))
  assert.equal((await listB()).length, 0) // 01A,01B 都已读 → 清空
})
t('gcInboxCur 畸形信箱记录不崩溃（逐 sid 自守）', async () => {
  // 直种一条畸形段的 inbox 键，使 listInboxSids 枚举到它；gcInboxCur 逐 sid try/catch + list 跳坏记录，
  // 应不崩整次 GC。
  const c = await getRedisClient()
  await c.zAdd(`${redisPrefix()}msg:inbox:Bad!Sid:cur:z`, [{ score: 1, value: 'x' }])
  await assert.doesNotReject(() => gcInboxCur(1_000_000_000_000, 1000))
})

const DAY = 86400 * 1000
const NOW = 1_000_000_000_000
// gcDeadSessions 年龄取自 LivenessStore.listFresh() 的 server-clock ageMs（Redis 下 = 服务端 TIME - beat_ts）。
// 故 fixture 的 beat_ts 须为相对**真实 now** 的数值 epoch-ms（非 ISO 串！Redis liveness 对其做算术），
// 才能让 ageMs 反映预期年龄。
const ageSelf = async (sid, daysAgo) => {
  const s = await kvGet('self', sid)
  await getKvStore().put({ ns: 'self', id: sid }, { ...s, beat_ts: Date.now() - daysAgo * DAY })
}
async function seedDead(sid, alias) {
  await writeSelf(sid, alias)
  // 写一条死 PID 注册表项，使该会话经 deadLocalSids 快路径被判为 DEAD（无活 PID = 死）。
  registerRaw(sid, process.env.NEIGHBORS_PROJECT_DIR, 2 ** 30)
  await writeCursor(sid, { broadcast: '01A' })
  await bumpChain(sid) // cont 命名空间
  await setStatus(sid, alias, 'x') // status 按 sid keyed（§2.1）
  await pubInbox(sid, 'new', { id: '01M', ts: 't', from: 'y', to: alias, body: 'z', reply_to: null }) // 信箱按 sid keyed
}

t('gcDeadSessions 清死+逾期会话全部元数据（self/cursor/cont/status/inbox），活会话保留', async () => {
  await seedDead('deadSid', 'dead-fox'); await ageSelf('deadSid', 31)
  await registerActive('amber-fox', 'liveSid') // 注册表非空
  await gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(!(await kvHas('self', 'deadSid')))
  assert.ok(!(await kvHas('bccur:chan', 'deadSid')))
  assert.ok(!(await kvHas('bccur:hook', 'deadSid')))
  assert.ok(!(await kvHas('cont', 'deadSid')))
  assert.ok(!(await kvHas('status', 'deadSid')))  // status 按 sid keyed
  assert.deepEqual((await listInbox('deadSid', 'new')).map((m) => m.id), [], 'deleteInbox（含 new/ 未认领消息）')
  assert.ok(await kvHas('self', 'liveSid'))
})

t('gcDeadSessions 死但未逾保留期（server-clock ageMs<=retention）→ 保留', async () => {
  await seedDead('deadSid', 'dead-fox'); await ageSelf('deadSid', 5)
  await registerActive('amber-fox', 'liveSid')
  await gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(await kvHas('self', 'deadSid'))
})

t('gcDeadSessions 缺 beat_ts 但 ts 新 → 保留（C-1 ②:ts 兜底，新孤儿不误回收）', async () => {
  await seedDead('deadSid', 'dead-fox')
  const s = await kvGet('self', 'deadSid'); delete s.beat_ts; s.ts = new Date(Date.now()).toISOString()
  await getKvStore().put({ ns: 'self', id: 'deadSid' }, s) // 无 beat_ts、ts 新
  await registerActive('amber-fox', 'liveSid')
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(await kvHas('self', 'deadSid'), '缺 beat_ts 但 ts 新 → ts 兜底年龄<retention → 保留')
})

t('gcDeadSessions 缺 beat_ts 且 ts 旧 → 回收（C-1 ②:ts 兜底使回收者完备，孤儿终被回收）', async () => {
  await seedDead('deadSid', 'dead-fox')
  const s = await kvGet('self', 'deadSid'); delete s.beat_ts; s.ts = new Date(Date.now() - 31 * DAY).toISOString()
  await getKvStore().put({ ns: 'self', id: 'deadSid' }, s) // 无 beat_ts、ts 旧
  await registerActive('amber-fox', 'liveSid')
  await gcDeadSessions(Date.now(), 30 * DAY, 'liveSid')
  assert.ok(!(await kvHas('self', 'deadSid')), '缺 beat_ts 且 ts 旧 → ts 兜底年龄>retention → 回收（孤儿不再永久泄漏）')
})

t('gcDeadSessions 注册表空 → 整体跳过', async () => {
  await seedDead('deadSid', 'dead-fox'); await ageSelf('deadSid', 31)
  await gcDeadSessions(NOW, 30 * DAY, null) // 未 registerActive → active 空
  assert.ok(await kvHas('self', 'deadSid'))
})

t('gcDeadSessions 永不删 currentSid（陈旧且注册表未列它）[C1]', async () => {
  await seedDead('curSid', 'violet-crane'); await ageSelf('curSid', 31)
  await registerActive('amber-fox', 'otherLive') // 注册表非空但不含 curSid
  await gcDeadSessions(NOW, 30 * DAY, 'curSid')
  assert.ok(await kvHas('self', 'curSid'))
  assert.ok(await kvHas('bccur:chan', 'curSid'))
  assert.deepEqual((await listInbox('curSid', 'new')).map((m) => m.id), ['01M'], 'currentSid 信箱保留')
})

t('gcDeadSessions 别名被活会话复用 → 死 sid 数据清空、复用别名的新 sid 不继承（§2.1 sid-keying 核心）', async () => {
  // 死会话 deadSid 持别名 amber-fox（信箱/状态按 deadSid keyed）；活会话 liveSid 复用别名 amber-fox。
  // sid-keying 后：死 sid 的信箱/状态随 sid 一并清；活会话有自己 liveSid 的信箱/状态，绝不继承死者的。
  await seedDead('deadSid', 'amber-fox'); await ageSelf('deadSid', 31)
  await registerActive('amber-fox', 'liveSid') // 活会话复用 amber-fox 别名
  await setStatus('liveSid', 'amber-fox', 'live') // 活会话自己 sid 的状态
  await gcDeadSessions(NOW, 30 * DAY, 'liveSid')
  assert.ok(!(await kvHas('self', 'deadSid')))      // 死 sid 键删
  assert.ok(!(await kvHas('status', 'deadSid')))    // 死 sid 状态删（不因别名复用而保留——它属 deadSid 非别名）
  assert.deepEqual((await listInbox('deadSid', 'new')).map((m) => m.id), [], '死 sid 信箱清空')
  assert.ok(await kvHas('status', 'liveSid'))        // 活会话自己 sid 的状态保留（独立、未继承死者）
  assert.equal((await kvGet('status', 'liveSid')).text, 'live', '复用别名的新会话见自己的状态，非死者的 x')
})

// §2.1 sid-keying 的正确性核心（无需 GC）：别名被回收复用后，新会话读自己 sid 的信箱——
// 不继承旧持有者残留在旧 sid 信箱里的消息。这正是 alias→sid keying 根除的「别名回收继承旧信箱」病根。
t('别名回收：新会话读自己 sid 信箱、不继承旧持有者的信箱（sid-keying 根因修复，无需 GC）', async () => {
  // 旧持有者 oldSid 曾持别名 amber-fox，其信箱（按 oldSid keyed）有一条未读。
  await pubInbox('oldSid', 'new', { id: '01OLD', ts: 't', from: 'jade-owl', to: 'amber-fox', body: '旧持有者的私信', reply_to: null })
  // 别名 amber-fox 被新会话 newSid 回收复用（claimAlias 把 alias→sid 映射改指 newSid）。
  await claimAlias('amber-fox', 'newSid')
  // 新会话读自己 sid 的信箱 → 空（绝不继承 oldSid 的 01OLD）。
  assert.deepEqual((await listInbox('newSid', 'new')).map((m) => m.id), [], '新会话信箱按自己 sid → 不含旧持有者消息')
  // 旧 sid 信箱的消息仍在旧 sid 名下（待 death-GC 回收），未泄漏给新会话。
  assert.deepEqual((await listInbox('oldSid', 'new')).map((m) => m.id), ['01OLD'], '旧持有者消息留旧 sid 名下')
})

t('gc(now,currentSid) 编排器：清死会话、留 currentSid', async () => {
  await seedDead('deadSid', 'dead-fox'); await ageSelf('deadSid', 31)
  await writeSelf('curSid', 'violet-crane'); await ageSelf('curSid', 31)
  await registerActive('amber-fox', 'otherLive')
  await gc(NOW, 'curSid') // 默认 30 天
  assert.ok(!(await kvHas('self', 'deadSid')))
  assert.ok(await kvHas('self', 'curSid'))
})

// ── gcAliasClaims：别名认领兜底回收（docs §4，修现状 releaseAlias 无调用方泄漏）──
const CLAIM_T0 = 1_700_000_000_000
const CLAIM_GRACE = 60_000
const aliasRec = (alias) => getKvStore().get(kvKey('alias', alias))

t('gcAliasClaims 回收孤儿认领（claim 后崩溃未 writeSelf：无 .self → DEAD、过 grace）', async () => {
  await claimAlias('amber-fox', 's1', CLAIM_T0) // 仅认领,从不 writeSelf → 孤儿（listFresh 永够不到）
  assert.ok(await aliasRec('amber-fox'), '认领键应存在')
  await gcAliasClaims(CLAIM_T0 + CLAIM_GRACE + 1) // 过 grace + DEAD → list 驱动回收
  assert.equal(await aliasRec('amber-fox'), null, '孤儿认领应被兜底回收')
})

t('gcAliasClaims 保留活会话认领（registerActive → ENGAGED）', async () => {
  await registerActive('amber-fox', 's1') // 活 .self
  await claimAlias('amber-fox', 's1', CLAIM_T0)
  await gcAliasClaims(CLAIM_T0 + CLAIM_GRACE + 1) // 过 grace 但持有者活 → 保留
  assert.ok(await aliasRec('amber-fox'), '活会话认领不可被回收')
})

t('gcAliasClaims 启动宽限内不回收（护 claim→writeSelf 空窗，即便暂无 .self）', async () => {
  await claimAlias('amber-fox', 's1', CLAIM_T0)
  await gcAliasClaims(CLAIM_T0 + 5000) // grace 内 → 不回收
  assert.ok(await aliasRec('amber-fox'), 'grace 内认领应保留')
})

t('gcAliasClaims lease 守卫保别名复用：现持有者活则不删（读 fresh lease）', async () => {
  await claimAlias('amber-fox', 's1', CLAIM_T0) // s1 孤儿（无 .self）
  // 过 grace,此刻 amber-fox 仍 DEAD（无 self）→ s2 自愈回收并以新 lease 重认领
  assert.equal(await claimAlias('amber-fox', 's2', CLAIM_T0 + CLAIM_GRACE + 1), true)
  assert.equal((await aliasRec('amber-fox')).sid, 's2', '现持有者应为 s2（新 lease）')
  await registerActive('amber-fox', 's2') // s2 赢得认领后登记为活会话
  await gcAliasClaims(CLAIM_T0 + CLAIM_GRACE + 2) // s2 活 → isClaimReclaimable=false → 不删
  assert.equal((await aliasRec('amber-fox'))?.sid, 's2', 's2 活认领应保留')
})
