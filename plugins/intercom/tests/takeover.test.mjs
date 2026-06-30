// tests/takeover.test.mjs
// Phase 3（别名接管）域逻辑：takeoverAlias 谓词（离线+宽限/force/to 在线门/self-noop/holder 在线拒）、
// 重路由（aliases 改指 + names HASH source + 族谱追加）、claimed 兜底、并发单赢家。无 Redis 时整套 SKIP。
import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { takeoverAlias } from '../lib/takeover.mjs'
import { ensureSessionRegistered } from '../lib/identity.mjs'
import { getAliasStore, getSessionStore, getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive, seedSelfWithBeat, seedBeatKey } from './helpers.mjs'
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

// ── Phase 4：resume 对账（CAS 重申不涨版 / 被夺名 HDEL / 主名转正 / 全被夺挑新名 + 通知） ──
const TSx = new Date(T0).toISOString()
async function holdNames(sid, primary, secondaries = []) {
  await registerActive(primary, sid) // claim primary + writeSelf(self.alias=primary) + 在线 PID
  await S().setName(sid, primary, { acquired_ts: TSx, source: 'system', by: sid, version: 1 })
  for (const x of secondaries) {
    await claimAlias(x, sid)
    await S().setName(sid, x, { acquired_ts: TSx, source: 'taken', by: sid, version: (await A().read(x)).version })
  }
}

t('resume 对账：被夺的副名从 names HDEL，幸存主名保留', async () => {
  await registerActive('boss', 'sB')            // 接管目标，在线
  await holdNames('sA', 'pname', ['xname'])      // A 持 pname(主) + xname(副)
  await seedBeatKey('sA', 1000)                  // A 离线
  await takeoverAlias({ alias: 'xname', toSid: 'sB', by: 'sB', force: true }) // B 夺 xname
  const primary = await ensureSessionRegistered('sA') // A resume 对账
  assert.equal(primary, 'pname', '幸存主名仍为主名')
  const names = await S().getNames('sA')
  assert.ok(names['pname'], 'pname 幸存（reaffirm 成功）')
  assert.ok(!names['xname'], 'xname 被夺 → reaffirm 失败 → 从 A 的 names HDEL')
})
t('resume 对账：主名被夺 → 幸存副名转正为主名', async () => {
  await registerActive('boss', 'sB')
  await holdNames('sA', 'alpha', ['zeta'])
  await seedBeatKey('sA', 1000)
  await takeoverAlias({ alias: 'alpha', toSid: 'sB', by: 'sB', force: true }) // 夺 A 的主名 alpha
  const primary = await ensureSessionRegistered('sA')
  assert.equal(primary, 'zeta', '主名 alpha 被夺 → 幸存副名 zeta 转正')
  assert.ok(!(await S().getNames('sA'))['alpha'], 'alpha 被夺 HDEL')
  assert.ok((await S().getNames('sA'))['zeta'], 'zeta 保留')
})
t('resume 对账：全部名被夺 → 挑新主名 + 写本会话信箱通知（含新持有者）', async () => {
  await registerActive('boss', 'sB')
  await holdNames('sA', 'solo')                  // A 仅持 solo
  await seedBeatKey('sA', 1000)
  await takeoverAlias({ alias: 'solo', toSid: 'sB', by: 'sB', force: true })
  const primary = await ensureSessionRegistered('sA')
  assert.notEqual(primary, 'solo', '原名被夺 → 换新主名')
  assert.match(primary, /^[a-z]+-[a-z]+(-\d+)?$/, '新主名是系统生成名')
  assert.ok(!(await S().getNames('sA'))['solo'], 'solo 不在 names')
  assert.equal((await S().getNames('sA'))[primary]?.source, 'system', '新主名 source:system')
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sA', box: 'new' })
  assert.ok(inbox.some((m) => /被接管/.test(m.body) && /solo/.test(m.body)), 'A 信箱有被夺通知（含 solo）')
  assert.ok(inbox.some((m) => /boss/.test(m.body)), '通知含新持有者 boss')
})
t('resume 对账：正常 resume（无人夺名）幂等保留，不误删、不通知', async () => {
  await holdNames('sA', 'steady', ['extra'])
  await seedBeatKey('sA', 1000)
  const primary = await ensureSessionRegistered('sA')
  assert.equal(primary, 'steady', '主名不变')
  assert.deepEqual(Object.keys(await S().getNames('sA')).sort(), ['extra', 'steady'], '两名都保留（reaffirm 成功）')
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sA', box: 'new' })
  assert.equal(inbox.length, 0, '无被夺 → 不写通知')
})
t('防脑裂：resume 后本会话在线，其名不可被并发接管（beat-first 保护）', async () => {
  await registerActive('boss', 'sB')
  await holdNames('sA', 'mine')
  await seedBeatKey('sA', 1000)               // A 先离线
  await ensureSessionRegistered('sA')          // A resume → beat-first 标 ONLINE
  const r = await takeoverAlias({ alias: 'mine', toSid: 'sB', by: 'sB', force: true })
  assert.deepEqual(r, { ok: false, reason: 'holder_active' }, 'resume 后 A 在线 → 其名不可被夺（对账窗口受保护）')
})

// ── Phase 7：端到端生命周期（接管→重路由→族谱/审计→原主 resume 改名+通知；过去消息留老 sid 可读） ──
t('端到端：离线 worker 被接管 → 路由/族谱/原主 resume 对账 + 旧消息留老 sid', async () => {
  await registerActive('boss', 'sB')          // 接管者 B 在线
  await holdNames('sW', 'worker')              // worker 会话 sW 持 worker(主名)
  await getMessageStore().post({ kind: 'inbox', sid: 'sW', box: 'new' }, // sW 离线前的一条未读
    { id: '01OLDMSG0000000000000000XX', ts: new Date().toISOString(), from: 'jade-owl', from_sid: 's9', to: 'worker', body: '旧任务' })
  await seedBeatKey('sW', 1000)                // sW 离线
  // B 接管 worker（force 越宽限）
  assert.equal((await takeoverAlias({ alias: 'worker', toSid: 'sB', by: 'sB', force: true })).ok, true)
  assert.equal((await A().read('worker')).sid, 'sB', '未来 send(to=worker) 路由到 B')
  // 族谱（审计 + 定位老 sid）：worker 先 sW 后 sB
  const hist = await A().listHistory('worker')
  assert.equal(hist[0].sid, 'sW'); assert.equal(hist.at(-1).sid, 'sB'); assert.equal(hist.at(-1).by, 'sB')
  // 过去消息**零迁移**：仍在老 sid(sW) 信箱、可经 query(as=sW)/读 sW 信箱取得（spec §4）
  assert.equal((await getMessageStore().list({ kind: 'inbox', sid: 'sW', box: 'new' })).some((m) => m.body === '旧任务'), true, '旧消息留 sW 信箱不迁移')
  // 原主 sW resume → worker 被夺 → 改新名 + 自己信箱被夺通知
  const newName = await ensureSessionRegistered('sW')
  assert.notEqual(newName, 'worker', 'sW 被夺主名 → 换新名')
  assert.ok(!(await S().getNames('sW'))['worker'], 'worker 从 sW names 清')
  assert.ok((await getMessageStore().list({ kind: 'inbox', sid: 'sW', box: 'new' })).some((m) => /被接管/.test(m.body)), 'sW 收到被夺通知')
})
