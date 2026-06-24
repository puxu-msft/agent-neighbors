import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../lib/identity.mjs'
import { beat, aliveState, aliveStateBySid, lastBeatBySid } from '../lib/heartbeat.mjs'
import { getSessionStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 阶段1 Redis 单后端：self/beat 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-heartbeat'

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

t('writeSelf（register）原子播种身份 + beat_ts；beat 刷新保留身份', async () => {
  await writeSelf('s1', 'amber-fox')
  const a = await readSelf('s1')
  assert.equal(a.alias, 'amber-fox'); assert.ok(a.beat_ts, 'register 原子建 beat_ts（无 seed-then-crash 窗口）'); assert.equal(a.state, 'active')
  await beat('s1', 'waiting')
  const b = await readSelf('s1')
  assert.equal(b.alias, 'amber-fox'); assert.equal(b.session_id, 's1')
  assert.equal(b.state, 'waiting'); assert.ok(b.beat_ts, 'beat 刷新 beat_ts')
})

t('beat：.self 不存在则 no-op（不创建）', async () => {
  await beat('ghost', 'active')
  assert.equal(await readSelf('ghost'), null)
})

t('aliveState：活 + beat 新鲜 → ENGAGED', async () => {
  await registerActive('amber-fox', 's1')
  assert.equal(await aliveState('amber-fox'), 'ENGAGED')
})

// 核心语义反转（二态）：本机活 PID + beat 陈旧（超 livenessTtl）→ DEAD（旧三态判 AMBIGUOUS 视活）。
// 合并 server 每 15s 必 beat（含推送泵），beat 陈旧 ⟺ server 死，活 PID 不再救活——server 死就是离线。
t('aliveState：本机活 pid + beat 陈旧（超 livenessTtl）→ DEAD（核心反转，旧为 AMBIGUOUS）', async () => {
  await registerActive('amber-fox', 's1')
  const self = await readSelf('s1')
  // beat_ts 数值 epoch-ms（Redis liveness 端口对其做算术；ISO 串会报错）。直写 session 记录改陈旧 beat。
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:s1`, JSON.stringify({ ...self, beat_ts: Date.now() - 3600_000 }))
  assert.equal(await aliveState('amber-fox'), 'DEAD')
})

t('aliveState：无存活会话持此别名 → DEAD', async () => {
  await writeSelf('s1', 'amber-fox')
  registerRaw('s1', process.env.INTERCOM_PROJECT_DIR, 2 ** 30) // 几乎不可能存在的 pid
  assert.equal(await aliveState('amber-fox'), 'DEAD')
})

// ── sid-keyed 存活查询（阶段1 新增，供后续阶段把内部身份迁到 sid）──
t('aliveStateBySid：活 + beat 新鲜 → ENGAGED；陈旧 beat → DEAD', async () => {
  await registerActive('amber-fox', 's1')
  assert.equal(await aliveStateBySid('s1'), 'ENGAGED')
  const self = await readSelf('s1')
  const c = await getRedisClient()
  await c.set(`${redisPrefix()}session:self:s1`, JSON.stringify({ ...self, beat_ts: Date.now() - 3600_000 }))
  assert.equal(await aliveStateBySid('s1'), 'DEAD', '陈旧 beat → DEAD（活 PID 不救活）')
})

t('aliveStateBySid：无记录 sid → DEAD', async () => {
  assert.equal(await aliveStateBySid('ghost'), 'DEAD')
})

t('lastBeatBySid：新鲜记录返回近似 now 的 epoch ms；无记录 → null', async () => {
  await registerActive('amber-fox', 's1')
  const ms = await lastBeatBySid('s1')
  assert.ok(typeof ms === 'number' && Math.abs(ms - Date.now()) < 5000, '新鲜 beat 贴近 now')
  assert.equal(await lastBeatBySid('ghost'), null, '无记录 → null')
})
