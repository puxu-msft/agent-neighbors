// tests/contract/redis-alias-takeover.test.mjs
// Phase 1（别名接管）存储原语契约：AliasStore 族谱（claim 根 / preempt 追加，与 version 同 EVAL 原子）+
// reaffirm 不涨版 CAS + listHistory 持久；SessionStore names HASH（setName/getNames/hasName/delName）+
// purgeSelf 删 names 键 + names 子键不污染 listSelf。无 Redis 时整套 SKIP。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { getAliasStore, getSessionStore, __resetStores } from '../../lib/storage/index.mjs'
import { getRedisClient, redisPrefix, __flushRedisNamespace, __closeRedis } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-alias-takeover'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const A = () => getAliasStore()
const S = () => getSessionStore()
const TS = '2026-06-30T00:00:00.000Z'

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

// ── AliasStore 族谱 ──
t('claimIfAbsent 写族谱根 {version:1, sid, ts, by}；by 缺省=sid', async () => {
  assert.equal(await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS }), true)
  const hist = await A().listHistory('amber-fox')
  assert.equal(hist.length, 1)
  assert.deepEqual(hist[0], { version: 1, sid: 's1', ts: TS, by: 's1' }) // by 缺省=sid
  assert.equal((await A().read('amber-fox')).version, 1)
})
t('claimIfAbsent 已存在 → false、不写第二条族谱', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  assert.equal(await A().claimIfAbsent('amber-fox', { sid: 's2', claimed_ts: TS }), false)
  assert.equal((await A().listHistory('amber-fox')).length, 1) // 仍只一条根
})
t('claimIfAbsent 显式 by 写进族谱', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS, by: 's9' })
  assert.equal((await A().listHistory('amber-fox'))[0].by, 's9')
})

t('preempt 涨版 + 追加族谱条目（与 version bump 同原子）', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  const nv = await A().preempt('amber-fox', 1, { sid: 's2', claimed_ts: TS, by: 's3' })
  assert.equal(nv, 2)
  assert.equal((await A().read('amber-fox')).sid, 's2')
  const hist = await A().listHistory('amber-fox')
  assert.equal(hist.length, 2)
  assert.deepEqual(hist[1], { version: 2, sid: 's2', ts: TS, by: 's3' }) // by=发起者
})
t('preempt version 不符 → null、族谱不变', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  assert.equal(await A().preempt('amber-fox', 99, { sid: 's2', claimed_ts: TS, by: 's2' }), null)
  assert.equal((await A().read('amber-fox')).sid, 's1') // 未动
  assert.equal((await A().listHistory('amber-fox')).length, 1) // 未追加
})
t('preempt 并发恰一成功、族谱恰追加一条（无双 append）', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  const rs = await Promise.all([
    A().preempt('amber-fox', 1, { sid: 's2', claimed_ts: TS, by: 's2' }),
    A().preempt('amber-fox', 1, { sid: 's3', claimed_ts: TS, by: 's3' }),
  ])
  assert.equal(rs.filter((r) => r != null).length, 1, '恰一个抢占成功（version CAS 守卫）')
  assert.equal((await A().listHistory('amber-fox')).length, 2, '族谱恰 根+1，无双 append')
})

// ── reaffirm（不涨版） ──
t('reaffirm 仍属自己且 version 匹配 → 返 version、不涨版、不写族谱', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  const v = await A().reaffirm('amber-fox', 1, { sid: 's1', claimed_ts: '2026-06-30T01:00:00.000Z' })
  assert.equal(v, 1, '返回 version 不变')
  assert.equal((await A().read('amber-fox')).version, 1, '不涨版')
  assert.equal((await A().read('amber-fox')).claimed_ts, '2026-06-30T01:00:00.000Z', 'claimed_ts 已刷')
  assert.equal((await A().listHistory('amber-fox')).length, 1, 'reaffirm 不写族谱')
})
t('reaffirm 被夺（version 变 / sid 变）→ null', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  await A().preempt('amber-fox', 1, { sid: 's2', claimed_ts: TS, by: 's2' }) // 被 s2 夺 → v2
  assert.equal(await A().reaffirm('amber-fox', 1, { sid: 's1', claimed_ts: TS }), null, 'version 不符')
  assert.equal(await A().reaffirm('amber-fox', 2, { sid: 's1', claimed_ts: TS }), null, 'sid 不符（现属 s2）')
})

// ── 族谱持久 ──
t('release 后族谱仍在（持久 provenance）', async () => {
  await A().claimIfAbsent('amber-fox', { sid: 's1', claimed_ts: TS })
  assert.equal(await A().releaseIfVersion('amber-fox', 1), true)
  assert.equal(await A().read('amber-fox'), null, '认领已释放')
  assert.equal((await A().listHistory('amber-fox')).length, 1, '族谱仍保留')
})

// ── SessionStore names HASH ──
t('setName/getNames/hasName/delName 往返', async () => {
  const meta = { acquired_ts: TS, source: 'system', by: 's1', version: 1 }
  await S().setName('s1', 'amber-fox', meta)
  assert.deepEqual((await S().getNames('s1'))['amber-fox'], meta)
  assert.equal(await S().hasName('s1', 'amber-fox'), true)
  assert.equal(await S().hasName('s1', 'ghost'), false)
  await S().delName('s1', 'amber-fox')
  assert.equal(await S().hasName('s1', 'amber-fox'), false)
  assert.deepEqual(await S().getNames('s1'), {})
})
t('一 sid 多名（1:N）', async () => {
  await S().setName('s1', 'amber-fox', { acquired_ts: TS, source: 'system', by: 's1', version: 1 })
  await S().setName('s1', 'jade-owl', { acquired_ts: TS, source: 'taken', by: 's1', version: 2 })
  assert.deepEqual(Object.keys(await S().getNames('s1')).sort(), ['amber-fox', 'jade-owl'])
  assert.equal((await S().getNames('s1'))['jade-owl'].source, 'taken')
})
t('purgeSelf 删 names 子键', async () => {
  await S().register('s1', { alias: 'amber-fox', ts: TS })
  await S().setName('s1', 'amber-fox', { acquired_ts: TS, source: 'system', by: 's1', version: 1 })
  await S().purgeSelf('s1')
  assert.deepEqual(await S().getNames('s1'), {}, 'names 随 purgeSelf 清')
  const c = await getRedisClient()
  assert.equal(await c.exists(`${redisPrefix()}session:self:s1:names`), 0, 'names 子键已删')
})
t('names 子键不污染 listSelf（selfSidFromKey 排除）', async () => {
  await S().register('s1', { alias: 'amber-fox', ts: TS })
  await S().setName('s1', 'amber-fox', { acquired_ts: TS, source: 'system', by: 's1', version: 1 })
  const selves = await S().listSelf()
  assert.equal(selves.filter((x) => x.id === 's1').length, 1, 's1 恰一条 self（names 子键不被当 self 主键）')
  assert.deepEqual(selves.map((x) => x.id).sort(), ['s1'], '只有 s1，无幻影 names 键')
})
