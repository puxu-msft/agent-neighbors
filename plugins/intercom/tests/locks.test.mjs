import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf } from '../lib/identity.mjs'
import { canonicalizeTarget } from '../lib/paths.mjs'
import { lockAcquire, lockRelease, lockList, lockFree, lockHolder, gcLocks } from '../lib/locks.mjs'
import { onlineAliases } from '../lib/sessions.mjs'
import { aliveState, aliveStateBySid } from '../lib/heartbeat.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 域层 API 现按 (ns, canonical) 工作；规范化在边界（canonicalizeTarget，单测见 lockprims）。
// 阶段5：holder 身份收口 sid——原语收 holder={sid,alias}（sid=身份/相等判定，alias=展示快照）。
// 这些 helper 用 {op}/{path} 原料构 target 再调，覆盖 op 与 path 两命名空间。holder 二元由调用处给。
const acq = (raw, holder, opts) => { const t = canonicalizeTarget(raw); return lockAcquire(t.ns, t.canonical, holder, opts) }
const rel = (raw, holder) => { const t = canonicalizeTarget(raw); return lockRelease(t.ns, t.canonical, holder) }
const free = (raw, now) => { const t = canonicalizeTarget(raw); return lockFree(t.ns, t.canonical, now) }
const holderOf = (raw, now) => { const t = canonicalizeTarget(raw); return lockHolder(t.ns, t.canonical, now) }

// 阶段1 Redis 单后端：self/lock/status 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-locks'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_MAX_HOLD_TTL
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  delete process.env.CLAUDE_PLUGIN_OPTION_LOCK_MAX_HOLD_TTL
  __resetStores()
})
const online = (alias, sid) => registerActive(alias, sid) // 活 pid + 新鲜 beat（返回 promise，调用处 await）
const H = (alias, sid) => ({ sid, alias }) // holder 二元（阶段5：身份=sid，展示=alias）
// 把某 self 的 beat 倒拨 ms 毫秒（阶段2：beat_ts 拆独立子键 → 盖 beat 子键即可，self 主记录不动）。
// beat 子键为数值 epoch-ms（Redis liveness 端口对其做算术；ISO 串会报错）。
const ageBeat = async (sid, ms) => { const c = await getRedisClient(); await c.set(`${redisPrefix()}session:self:${sid}:beat`, String(Date.now() - ms)) }

t('acquire 新资源 → 持有 + 规范化', async () => {
  await online('amber-fox', 'sA')
  const r = await acq({ path: 'src/auth/' }, H('amber-fox', 'sA'))
  assert.equal(r.held, true); assert.equal(r.resource, 'src/auth'); assert.equal(r.ns, 'path')
})
t('同资源被他人持有 → 未持有，返回持有者', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))).held, true)
  const r = await acq({ path: 'src/auth' }, H('jade-owl', 'sB'))
  assert.equal(r.held, false); assert.equal(r.holder, 'amber-fox')
})
t('重叠（父子）冲突；不重叠可并持', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  assert.equal((await acq({ path: 'src/auth/login' }, H('jade-owl', 'sB'))).held, false, '子区段应冲突')
  assert.equal((await acq({ path: 'src/api' }, H('jade-owl', 'sB'))).held, true, '不重叠可并持')
})
t('op 命名空间：同名冲突、异名可并持', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ op: 'deploy' }, H('amber-fox', 'sA'))).held, true)
  assert.equal((await acq({ op: 'deploy' }, H('jade-owl', 'sB'))).held, false, '同名 op 冲突')
  assert.equal((await acq({ op: 'migrate' }, H('jade-owl', 'sB'))).held, true, '异名 op 可并持')
})
t('op 与 path 跨命名空间互不冲突', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  assert.equal((await acq({ op: 'deploy' }, H('amber-fox', 'sA'))).held, true)
  assert.equal((await acq({ path: 'deploy' }, H('jade-owl', 'sB'))).held, true, 'op:deploy 与 path:deploy 不冲突')
})
t('重入：同持有者重取同资源 → 持有(reentrant)', async () => {
  await online('amber-fox', 'sA')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  const r = await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  assert.equal(r.held, true); assert.equal(r.reentrant, true)
})
t('持有者 DEAD → 锁被回收，他人可获', async () => {
  await writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.INTERCOM_PROJECT_DIR, 2 ** 30) // 死 pid
  assert.equal((await acq({ path: 'src/auth' }, H('ghost', 'sDead'))).held, true) // ghost 建锁（建后即 DEAD）
  await online('amber-fox', 'sA')
  assert.equal((await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))).held, true, 'DEAD 持有者锁应被回收')
})
t('纯-beat DEAD（无注册表项 + beat_ts 超 livenessTtl）→ 锁被回收 [跨机分支]', async () => {
  await writeSelf('sFar', 'phantom') // 仅 .self，无 registerRaw/registerActive → 无 PID 注册表项
  assert.equal((await acq({ path: 'src/auth' }, H('phantom', 'sFar'))).held, true) // 建锁（此刻 beat 新鲜）
  await ageBeat('sFar', 3600_000) // beat_ts 改为 1 小时前，超默认 45s livenessTtl → 纯-beat DEAD
  assert.deepEqual(await onlineAliases(), [], 'phantom 应被排除出在线集（DEAD）')
  await online('amber-fox', 'sA')
  assert.equal((await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))).held, true, '纯-beat DEAD 持有者锁应被回收')
})
t('核心反转：本机活 pid 持有者 beat 陈旧（超 livenessTtl）→ DEAD → 锁被回收（旧三态 AMBIGUOUS 不回收）', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  await ageBeat('sA', 7200_000) // sA 仍有活 PID，但 beat 倒拨 2 小时 → 二态判 DEAD（活 PID 不再救活陈旧 beat）
  assert.equal((await acq({ path: 'src/auth' }, H('jade-owl', 'sB'))).held, true, '陈旧 beat 持有者锁应被回收')
})
t('release：持有者可释放、非持有者不可；释放后他人可获', async () => {
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  assert.equal((await rel({ path: 'src/auth' }, H('jade-owl', 'sB'))).released, false)
  assert.equal((await rel({ path: 'src/auth' }, H('amber-fox', 'sA'))).released, true)
  assert.equal((await acq({ path: 'src/auth' }, H('jade-owl', 'sB'))).held, true)
})
t('lockFree / lockHolder / lockList', async () => {
  await online('amber-fox', 'sA')
  assert.equal(await free({ path: 'src/auth' }), true); assert.equal(await holderOf({ path: 'src/auth' }), null)
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'), { note: '改登录' })
  assert.equal(await free({ path: 'src/auth' }), false)
  assert.equal(await free({ path: 'src/auth/x' }), false, '重叠也算不空闲')
  assert.equal(await free({ path: 'src/api' }), true)
  assert.equal(await holderOf({ path: 'src/auth/x' }), 'amber-fox')
  const list = await lockList()
  assert.equal(list.length, 1)
  assert.equal(list[0].resource, 'src/auth'); assert.equal(list[0].ns, 'path'); assert.equal(list[0].holder, 'amber-fox'); assert.equal(list[0].note, '改登录')
})
t('gcLocks：清可回收（DEAD）锁', async () => {
  await writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.INTERCOM_PROJECT_DIR, 2 ** 30)
  await acq({ path: 'src/auth' }, H('ghost', 'sDead'))
  await online('amber-fox', 'sA')
  assert.equal((await lockList()).length, 0, 'DEAD 锁不计入 live list')
  await gcLocks()
  assert.equal(await free({ path: 'src/auth' }), true, 'gc 后锁文件已清')
})
t('非法 path → canonicalizeTarget 抛', async () => {
  await online('amber-fox', 'sA')
  assert.throws(() => canonicalizeTarget({ path: '../escape' }))
})

// ── 阶段5 核心收益：别名复用锁不假活（holder 身份收口 sid）──
// 场景：S1(sid1=s1, amber-fox) 持锁 → S1 死 → 别名 amber-fox 被 S2(sid2=s2，活) 复用占用。
// 旧实现（holder 裸别名）：reclaimable 经 aliveState("amber-fox") 查到 S2（活）→ 误判死者锁仍被活人持有、不回收。
// 新实现（holder_sid=s1）：reclaimable 经 aliveStateBySid("s1")=DEAD → 正确回收。
// 本测试在旧实现下会 fail（锁假活、acq 报冲突 held=false），新实现下通过——用对比断言确保非 vacuous。
t('别名复用不令死者锁假活：旧 holder 死、别名被活人复用 → 锁仍可回收（按 sid 判，非别名）', async () => {
  // 1) S1 活、持锁
  await online('amber-fox', 's1')
  assert.equal((await acq({ path: 'src/auth' }, H('amber-fox', 's1'))).held, true, 'S1 建锁')
  // 2) S1 死：beat 倒拨超 livenessTtl（活 PID 也不救活，§6.0 二态）
  await ageBeat('s1', 7200_000)
  assert.equal(await aliveStateBySid('s1'), 'DEAD', 'S1 已 DEAD')
  // 3) 别名 amber-fox 被新会话 S2 复用占用且 S2 活（writeSelf 同别名 + 活 PID + 新鲜 beat）
  await online('amber-fox', 's2')
  // 对比断言（证非 vacuous）：旧的别名聚合查询会查到 S2 活——若 reclaimable 仍按别名，则死者锁假活、不回收。
  assert.equal(await aliveState('amber-fox'), 'ONLINE', '别名聚合查询仍见 amber-fox 在线（因 S2 复用占用、活）')
  assert.equal(await aliveStateBySid('s2'), 'ONLINE', 'S2 本身在线')
  // 4) 关键不变量：死者(holder_sid=s1)的锁应判可回收 → 第三方(s3)可获、且 lockList 不再含该锁。
  assert.equal((await lockList()).length, 0, '死者锁经 sid 判 DEAD → 不计入活锁（旧实现会因别名复用误判活、计 1）')
  await online('teal-cat', 's3')
  assert.equal((await acq({ path: 'src/auth' }, H('teal-cat', 's3'))).held, true, '死者锁被回收 → s3 可获（旧实现会 held=false 报 amber-fox 冲突）')
})

// ── LOCK_MAX_HOLD_TTL（绝对最长持有上限，与存活解耦的止血钝器）──
// 动机：server 活但 Claude 循环卡死/被遗弃的持有者 beat 永新鲜 → ONLINE → 经 livenessTtl 永不回收（默认 ttl_s=0），
// 是唯一能造永久死锁的窟窿。LOCK_MAX_HOLD_TTL>0 时，持锁超此时长即可回收，**不论持有者 ONLINE/DEAD**。
// 注：lockList/lockFree/lockHolder 把注入的 now 透传给 reclaimable → 用未来 now 模拟「持锁已超 maxHold」而 holder 仍活，
// 这正是与存活解耦的关键断言（holder 全程 ONLINE，若误把判据写成只在 DEAD 生效则抓不到 → 非 vacuous）。
const HOUR = 3600_000
t('LOCK_MAX_HOLD_TTL=0（默认）：ONLINE 持有者超长持锁不回收（保持现状）', async () => {
  await online('amber-fox', 'sA')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  const farFuture = Date.now() + 1000 * HOUR // 远超任何 maxHold，但旋钮关 → 不应回收
  assert.equal(await aliveStateBySid('sA'), 'ONLINE', 'holder 全程在线')
  assert.equal((await lockList(farFuture)).length, 1, '旋钮关 → 即便持锁 1000 小时也不回收')
  assert.equal(await free({ path: 'src/auth' }, farFuture), false, '锁仍占用')
})
t('LOCK_MAX_HOLD_TTL=N>0：ONLINE 持有者持锁超 N 秒也被回收（与存活解耦的关键）', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_MAX_HOLD_TTL = '600' // 10 分钟绝对上限
  await online('amber-fox', 'sA')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  assert.equal(await aliveStateBySid('sA'), 'ONLINE', 'holder 全程在线（非 DEAD——证回收源于绝对上限而非存活）')
  // 未到上限（持锁 5 分钟 < 10 分钟）→ 仍持有
  assert.equal((await lockList(Date.now() + 5 * 60_000)).length, 1, '未超 maxHold → 不回收')
  // 越过上限（持锁 20 分钟 > 10 分钟）→ 回收，尽管 holder 仍 ONLINE
  const past = Date.now() + 20 * 60_000
  assert.equal((await lockList(past)).length, 0, 'ONLINE 持有者超 maxHold → 锁不计入活锁')
  assert.equal(await free({ path: 'src/auth' }, past), true, 'ONLINE 持有者超 maxHold → 锁判空闲（可被他人抢）')
})
t('LOCK_MAX_HOLD_TTL：acquire 路径也回收超时锁（真实墙钟，小 maxHold）', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_LOCK_MAX_HOLD_TTL = '1' // 1 秒上限
  await online('amber-fox', 'sA'); await online('jade-owl', 'sB')
  await acq({ path: 'src/auth' }, H('amber-fox', 'sA'))
  await new Promise((r) => setTimeout(r, 1100)) // 真实等待超 1 秒（acquire 内部 reclaimable 用默认 Date.now()）
  assert.equal(await aliveStateBySid('sA'), 'ONLINE', '原持有者仍在线')
  const r = await acq({ path: 'src/auth' }, H('jade-owl', 'sB'))
  assert.equal(r.held, true, 'ONLINE 原持有者锁超 maxHold → acquireViaAtomic 偷走、jade-owl 可获')
})

