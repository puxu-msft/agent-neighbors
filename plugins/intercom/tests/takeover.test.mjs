// tests/takeover.test.mjs
// Phase 3（别名接管）域逻辑：takeoverAlias 谓词（离线+宽限/force/to 在线门/self-noop/holder 在线拒）、
// 重路由（aliases 改指 + names HASH source + 族谱追加）、claimed 兜底、并发单赢家。无 Redis 时整套 SKIP。
import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { takeoverAlias } from '../lib/takeover.mjs'
import { getAliasStore, getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive, seedSelfWithBeat } from './helpers.mjs'
import { claimAlias } from '../lib/alias-claim.mjs'

const NS = 'test-takeover'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

const A = () => getAliasStore()
const S = () => getSessionStore()
const T0 = 1_700_000_000_000
const PAST_GRACE = T0 + 61_000 // claimed_ts=T0 → 过 60s 启动宽限

// 造一个「离线持有 alias 的会话」：claimAlias(claimed_ts=T0) + 陈旧 beat → DEAD（不在线）。
async function offlineHolder(alias, sid) {
  await claimAlias(alias, sid, T0)
  await seedSelfWithBeat(sid, { alias, session_id: sid, ts: new Date(T0).toISOString() }, 1000)
}

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'proj-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.INTERCOM_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => { delete process.env.CLAUDE_CODE_SESSION_ID })
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

t('离线持有 + 过宽限 + 默认 → 接管成功，aliases 改指 + names source=taken + 族谱追加', async () => {
  await registerActive('boss', 'sB')        // to 在线
  await offlineHolder('worker', 'sW')        // worker 由离线 sW 持有
  const r = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB' }, PAST_GRACE)
  assert.equal(r.ok, true); assert.equal(r.outcome, 'taken'); assert.equal(r.version, 2)
  assert.equal((await A().read('worker')).sid, 'sB', 'aliases 改指 sB')
  assert.equal((await S().getNames('sB'))['worker'].source, 'taken')
  assert.equal((await S().getNames('sB'))['worker'].by, 'sB')
  const hist = await A().listHistory('worker')
  assert.equal(hist.length, 2); assert.deepEqual(hist[1].sid, 'sB'); assert.equal(hist[1].by, 'sB')
})
t('第三方接管 → source=transferred、by=发起者', async () => {
  await registerActive('boss', 'sB')
  await offlineHolder('worker', 'sW')
  const r = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sC' }, PAST_GRACE) // 发起者 sC ≠ to sB
  assert.equal(r.outcome, 'transferred')
  assert.equal((await S().getNames('sB'))['worker'].source, 'transferred')
  assert.equal((await S().getNames('sB'))['worker'].by, 'sC')
  assert.equal((await A().listHistory('worker'))[1].by, 'sC')
})
t('离线但在宽限内 + 默认 → 拒(holder_active)；force → 成功', async () => {
  await registerActive('boss', 'sB')
  await offlineHolder('worker', 'sW')
  const reject = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB' }, T0 + 1_000) // 宽限内
  assert.deepEqual(reject, { ok: false, reason: 'holder_active' })
  assert.equal((await A().read('worker')).sid, 'sW', '未接管')
  const forced = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB', force: true }, T0 + 1_000)
  assert.equal(forced.ok, true, 'force 越宽限即接管')
  assert.equal((await A().read('worker')).sid, 'sB')
})
t('持有者在线 → 拒(holder_active)', async () => {
  await registerActive('boss', 'sB')
  await registerActive('worker', 'sW')      // sW 在线持有 worker
  const r = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB', force: true }, PAST_GRACE)
  assert.deepEqual(r, { ok: false, reason: 'holder_active' }, '在线持有者即便 force 也不可夺')
})
t('to 离线 → 拒(to_offline)', async () => {
  await offlineHolder('worker', 'sW')
  await offlineHolder('boss', 'sB')          // to 也离线
  const r = await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB', force: true }, PAST_GRACE)
  assert.deepEqual(r, { ok: false, reason: 'to_offline' })
})
t('self-takeover（to==当前持有者）→ noop，不涨版/不写族谱', async () => {
  await registerActive('boss', 'sB')
  await claimAlias('boss-extra', 'sB', T0)   // sB 已持有 boss-extra
  const before = (await A().read('boss-extra')).version
  const r = await takeoverAlias({ alias: 'boss-extra', toSid: 'sB', by: 'sB' }, PAST_GRACE)
  assert.equal(r.outcome, 'noop')
  assert.equal((await A().read('boss-extra')).version, before, '不涨版')
  assert.equal((await A().listHistory('boss-extra')).length, 1, 'noop 不写族谱')
})
t('别名无人持有（缺失）→ claimed 兜底为 to', async () => {
  await registerActive('boss', 'sB')
  const r = await takeoverAlias({ alias: 'ghost-name', toSid: 'sB', by: 'sB' }, PAST_GRACE)
  assert.equal(r.outcome, 'claimed'); assert.equal(r.version, 1)
  assert.equal((await A().read('ghost-name')).sid, 'sB')
  assert.equal((await S().getNames('sB'))['ghost-name'].source, 'taken')
})
t('并发两接管 → 恰一成功（version CAS）', async () => {
  await registerActive('boss1', 'sB1')
  await registerActive('boss2', 'sB2')
  await offlineHolder('worker', 'sW')
  const rs = await Promise.all([
    takeoverAlias({ alias: 'worker', toSid: 'sB1', by: 'sB1' }, PAST_GRACE),
    takeoverAlias({ alias: 'worker', toSid: 'sB2', by: 'sB2' }, PAST_GRACE),
  ])
  assert.equal(rs.filter((r) => r.ok && (r.outcome === 'taken')).length, 1, '恰一个真接管成功')
  const holder = (await A().read('worker')).sid
  assert.ok(holder === 'sB1' || holder === 'sB2')
  assert.equal((await A().listHistory('worker')).length, 2, '族谱恰 根+1')
})
