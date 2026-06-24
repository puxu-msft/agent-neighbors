// tests/contract/redis-find-session.test.mjs
// find-session-on-Redis：describeSessions 经存储端口后端无关。证明 Redis 后端下——
//  非 global：listSelves(KVStore.list 'self') + countInbox(MessageStore) + liveness 对齐运行时
//    （数值 beat_ts 经 parseBeat、无本机 pid 时按 beat 新鲜度跨机三态）；此前 find-session 纯 FS、Redis 下显示空。
//  global：按各会话 cwd 的工作区 namespace 跨 namespace 读 self（隔离安全：只本机注册表已知 cwd；env 读后复原）。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { getMessageStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient, redisPrefix, __resetRepoKey, repoKeyFor } from '../../lib/storage/redis/conn.mjs'
import { describeSessions } from '../../scripts/find-session.mjs'
import { seedSelfWithBeat } from '../helpers.mjs'

const NS = 'test-find-session'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})
beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  __resetStores(); __resetRepoKey()
  if (redisUp) await __flushRedisNamespace()
})
const t = (name, fn) => test(name, { skip: redisUp ? false : 'Redis 不可达，跳过' }, fn)

const NOW = Date.parse('2026-06-16T12:00:00.000Z')
// 种 self（阶段2：beat_ts 拆独立子键）：写 self 主键(无 beat_ts) + beat 子键＝beatMs（可控数值）。
// find-session 的 listSelf 读合并视图取 self.beat_ts（来自 beat 子键），对注入的 NOW 算 ageMs。
// 直写而非 register：要保留可控数值 beat_ts（register 会盖为服务端 TIME），且部分用例故意无 beat。
async function seedSelf(sid, alias, beatMs) {
  await seedSelfWithBeat(sid, { alias, session_id: sid, ts: new Date(NOW).toISOString(), state: 'active' }, beatMs)
}

// ---------- 非 global：端口枚举 + 数值 beat_ts + 跨机三态 + 信箱 ----------

t('非 global：listSelves 经 SessionStore 读 Redis self（此前后端下显示空）', async () => {
  await seedSelf('sid-a', 'redis-owl', NOW - 5_000)
  const r = await describeSessions({ all: true, now: NOW })
  assert.ok(r.found >= 1, '应枚举到 Redis 里的 self（非空）')
  assert.ok(r.sessions.some((s) => s.alias === 'redis-owl'))
})

t('非 global：数值 beat_ts → 二态（无本机 pid：纯 beat 新鲜度，对齐运行时跨机语义）', async () => {
  await seedSelf('sid-eng', 'eng-owl', NOW - 5_000)        // 新鲜 → ENGAGED
  await seedSelf('sid-stale', 'stale-owl', NOW - 60_000)    // 超 45s livenessTtl → DEAD
  await seedSelf('sid-dead', 'dead-owl', NOW - 3_600_000)   // 远超 → DEAD
  const r = await describeSessions({ all: true, now: NOW })
  const by = Object.fromEntries(r.sessions.map((s) => [s.alias, s.liveness]))
  assert.equal(by['eng-owl'], 'ENGAGED')
  assert.equal(by['stale-owl'], 'DEAD', '超 livenessTtl 的陈旧 beat → DEAD（二态，无中间态）')
  assert.equal(by['dead-owl'], 'DEAD')
  // beat_ts 来自 Redis 应为数值（确认 parseBeat 真在处理数值而非 ISO）。
  assert.equal(typeof r.sessions.find((s) => s.alias === 'eng-owl').self.beat_ts, 'number')
})

t('非 global：无 beat 的 self → DEAD（无 pid + ageMs null）', async () => {
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:sid-nb`, JSON.stringify({ alias: 'nobeat-owl', session_id: 'sid-nb', ts: new Date(NOW).toISOString() }))
  const r = await describeSessions({ query: 'nobeat-owl', now: NOW })
  assert.equal(r.sessions[0].liveness, 'DEAD')
})

t('非 global：信箱未读计数经 MessageStore（信箱按 sid keyed）', async () => {
  await seedSelf('sid-i', 'inbox-owl', NOW)
  // 信箱按 sid keyed（§2.1）：投递到会话 sid-i 的信箱。
  await getMessageStore().post({ kind: 'inbox', sid: 'sid-i', box: 'new' }, { id: 'msg-1', from: 'x', to: 'inbox-owl', body: '1' })
  await getMessageStore().post({ kind: 'inbox', sid: 'sid-i', box: 'new' }, { id: 'msg-2', from: 'y', to: 'inbox-owl', body: '2' })
  const r = await describeSessions({ query: 'inbox-owl', now: NOW })
  assert.equal(r.sessions[0].inboxUnread, 2)
})

// ---------- global：跨 namespace 按会话 cwd 读 self + env 复原 ----------

t('global：按会话 cwd 的工作区 namespace 跨 namespace 读 self，且循环后 env 复原', async () => {
  // 临时 git 仓库作会话 cwd → repoKeyFor 派生其独有 namespace（不与 NS 冲突、不污染真数据）。
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'gitproj-')))
  execFileSync('git', ['init', '-q', proj])
  execFileSync('git', ['-C', proj, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init'])
  __resetRepoKey()
  // 不设显式 namespace，使 repoKeyFor(proj) 走 git 派生（否则显式 NS 覆盖一切 cwd）。
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  const projNs = repoKeyFor(proj)
  assert.notEqual(projNs, NS, 'proj 的派生 namespace 应与 NS 不同（真跨 namespace）')

  // 在 proj 的 namespace 里种 self。
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = projNs
  __resetStores()
  const cProj = await getRedisClient()
  // 阶段2：self 主键(无 beat_ts) + beat 子键(NOW-5000)，写在 proj 的派生 namespace（redisPrefix() 现= projNs）。
  await cProj.set(`${redisPrefix()}session:self:sid-g`,
    JSON.stringify({ alias: 'global-owl', session_id: 'sid-g', ts: new Date(NOW).toISOString(), state: 'active' }))
  await cProj.set(`${redisPrefix()}session:self:sid-g:beat`, String(NOW - 5_000))
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()

  // 注册表：alive pid（本进程）+ cwd=proj → global 由此枚举。
  const sdir = join(process.env.CLAUDE_CONFIG_DIR, 'sessions'); mkdirSync(sdir, { recursive: true })
  writeFileSync(join(sdir, 'mock-sid-g.json'), JSON.stringify({ pid: process.pid, sessionId: 'sid-g', cwd: proj }))

  const before = process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE // undefined
  const r = await describeSessions({ global: true, now: NOW })
  assert.equal(process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE, before, 'global 循环后 namespace env 必须复原（不泄漏）')

  const s = r.sessions.find((x) => x.sessionId === 'sid-g')
  assert.ok(s, 'global 应枚举该会话')
  assert.equal(s.alias, 'global-owl', 'self 应从 proj 的派生 namespace 跨 namespace 读到')
  assert.equal(s.liveness, 'ENGAGED', 'alive pid + 新鲜 beat → ENGAGED')

  // 清理 proj 的 namespace + 复原 NS。
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = projNs; __resetStores(); await __flushRedisNamespace()
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS; __resetStores()
})
