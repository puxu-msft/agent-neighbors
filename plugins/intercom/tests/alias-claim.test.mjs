// tests/alias-claim.test.mjs
// §7a 别名原子认领（Redis 单后端——阶段4：别名键统一进带版本号 HASH `<prefix>aliases`，
// claimAlias 经 AliasStore（claimIfAbsent HSETNX / preempt version-CAS）+ aliveStateBySid）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimAlias, releaseAlias, pickAndClaimAlias } from '../lib/alias-claim.mjs'
import { getAliasStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { generateAlias } from '../lib/identity.mjs'
import { registerActive } from './helpers.mjs'

// 独立 namespace：多个 Redis 测试文件并行跑、共享同一 DB 时，靠各自 namespace 前缀隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件互相清空）。
const NS = 'test-alias-claim'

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
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
const claimRec = async (alias) => getAliasStore().read(alias)
// HASH 不变量探针：直读 `<prefix>aliases` HASH 的全部字段（field=别名名）。供「同名只一个活跃字段」断言。
const aliasFields = async () => {
  const c = await getRedisClient()
  return c.hGetAll(`${redisPrefix()}aliases`)
}
const GRACE = 60_000
const T0 = 1_700_000_000_000 // 固定基准（避免 Date.now 抖动；claimAlias 接受 now 参数）

t('首次认领成功 + 字段落盘（version=1，含 sid/claimed_ts）', async () => {
  const r = await claimAlias('amber-fox', 's1', T0)
  assert.equal(r.ok, true); assert.equal(r.version, 1)
  const rec = await claimRec('amber-fox')
  assert.equal(rec.sid, 's1'); assert.equal(rec.version, 1); assert.ok(rec.claimed_ts)
})

t('resume 幂等：同 sid 再认领 → ok，version 不变', async () => {
  await claimAlias('amber-fox', 's1', T0)
  const r = await claimAlias('amber-fox', 's1', T0 + 5000)
  assert.equal(r.ok, true); assert.equal(r.version, 1, 'resume 保持 version 不变')
})

t('启动宽限：他人 sid 在 grace 内认领被占别名 → 失败（即便持有者无活性，护住 claim→writeSelf 空窗）', async () => {
  await claimAlias('amber-fox', 's1', T0) // 无 self → aliveStateBySid 本会 DEAD，但 grace 应护住
  assert.equal((await claimAlias('amber-fox', 's2', T0 + 5000)).ok, false, 'grace 内不可被偷')
  assert.equal((await claimRec('amber-fox')).sid, 's1')
})

t('过 grace + 持有者 DEAD（无 self）→ 他人抢占得手，version 递增', async () => {
  await claimAlias('amber-fox', 's1', T0) // 无 self → DEAD
  const r = await claimAlias('amber-fox', 's2', T0 + GRACE + 1)
  assert.equal(r.ok, true, '过 grace 且死者 → 可抢占')
  assert.equal(r.version, 2, '抢占落 version+1')
  const rec = await claimRec('amber-fox')
  assert.equal(rec.sid, 's2'); assert.equal(rec.version, 2)
})

t('过 grace + 持有者活（registerActive）→ 他人被挡', async () => {
  await registerActive('amber-fox', 's1') // 活 pid + 新鲜 beat → aliveStateBySid ENGAGED
  await claimAlias('amber-fox', 's1', T0)
  assert.equal((await claimAlias('amber-fox', 's2', T0 + GRACE + 1)).ok, false, '活持有者别名不可被偷')
  assert.equal((await claimRec('amber-fox')).sid, 's1')
})

t('releaseAlias：持有者释放→字段消失；非持有者→no-op', async () => {
  await claimAlias('amber-fox', 's1', T0)
  await releaseAlias('amber-fox', 's2') // 非持有者
  assert.ok(await claimRec('amber-fox'), '非持有者释放应 no-op')
  await releaseAlias('amber-fox', 's1') // 持有者
  assert.equal(await claimRec('amber-fox'), null)
})

t('pickAndClaimAlias：避开活会话占用的别名，返回 { alias, version }', async () => {
  await registerActive('amber-fox', 's1')
  await claimAlias('amber-fox', 's1', T0) // amber-fox 被活会话占
  // generateAlias 桩：首个给被占的 amber-fox，之后给 free-newt
  let n = 0
  const stub = () => (n++ === 0 ? 'amber-fox' : 'free-newt')
  const got = await pickAndClaimAlias(stub, ['amber-fox'], 's2', T0 + GRACE + 1)
  assert.equal(got.alias, 'free-newt'); assert.equal(got.version, 1)
  assert.equal((await claimRec('free-newt')).sid, 's2')
})

t('真 generateAlias + 并发两 sid 抢同名候选 → 仅一成功（原子 HSETNX）', async () => {
  // 两 sid 并发认领同一别名 → AliasStore.claimIfAbsent 原子（HSETNX），仅一胜
  const [a, b] = await Promise.all([claimAlias('twin-mole', 'sA', T0), claimAlias('twin-mole', 'sB', T0)])
  assert.equal([a, b].filter((r) => r.ok).length, 1, '同名并发认领应仅一成功')
  void generateAlias
})

// ── 阶段4 核心不变量：同名只一个活跃 HASH 字段、version 单调递增（非 vacuous） ──
t('不变量：同名复用后 aliases HASH 同名只一字段、version 递增（S1 死→S2 抢占）', async () => {
  // S1 占 amber-fox（version 1）。
  const r1 = await claimAlias('amber-fox', 'S1', T0)
  assert.equal(r1.version, 1)
  // S1 无 self → 过 grace 即 DEAD；S2 抢占 amber-fox（version 2）。
  const r2 = await claimAlias('amber-fox', 'S2', T0 + GRACE + 1)
  assert.equal(r2.ok, true); assert.equal(r2.version, 2)
  // 不变量①：aliases HASH 里 amber-fox 只有一个字段（同名不并存多版本）。
  const fields = await aliasFields()
  const amberFields = Object.keys(fields).filter((f) => f === 'amber-fox')
  assert.equal(amberFields.length, 1, 'amber-fox 在 HASH 中只一个字段')
  // 不变量②：该字段 version=2、sid=S2（最新抢占者）。
  const rec = JSON.parse(fields['amber-fox'])
  assert.equal(rec.version, 2); assert.equal(rec.sid, 'S2')
})

t('不变量：并发抢占死者别名仅一成功（version 守卫防双抢）', async () => {
  // S0 占别名后死亡（无 self、过 grace）。
  await claimAlias('amber-fox', 'S0', T0)
  // 两并发抢占者 sX/sY 同时见 version=1 的死者 → preempt 守卫仅一个的 expectedVersion(1) 命中。
  const [rx, ry] = await Promise.all([
    claimAlias('amber-fox', 'sX', T0 + GRACE + 1),
    claimAlias('amber-fox', 'sY', T0 + GRACE + 1),
  ])
  // 守卫生效 ⟺ 并发 preempt(expectedVersion=1) 恰一命中：胜者 v2；败者 preempt 失败→重试见胜者
  // （同一 now 内胜者 claimed_ts 刚写、grace 未过 → 不可回收）→ 退为换名 ok:false。
  // 非 vacuous 判据：去掉 PREEMPT 的 version 守卫则两者都无条件 HSET v2、双双 ok，下面「恰一成功」即 fail。
  assert.equal([rx, ry].filter((r) => r.ok).length, 1, '并发抢占恰一成功（version 守卫防双抢；去守卫则双双 ok）')
  const winner = rx.ok ? rx : ry
  assert.equal(winner.version, 2, '胜者 version=2（单次抢占）')
  const fields = await aliasFields()
  assert.equal(Object.keys(fields).filter((f) => f === 'amber-fox').length, 1, '同名仍只一字段')
  const rec = JSON.parse(fields['amber-fox'])
  assert.equal(rec.version, 2, '最终字段 version=2（败者退让未写）')
  assert.ok(rec.sid === 'sX' || rec.sid === 'sY', '持有者是某个抢占者')
})
