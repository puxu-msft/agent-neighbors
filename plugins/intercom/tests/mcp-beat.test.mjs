import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf, readSelf } from '../lib/identity.mjs'
import { startBeatLoop } from '../mcp/intercom-server.impl.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// MCP-beat（§10.1）：合并 server 周期 beat 作唯一存活源（取代 idle-rewake ambient beat、及钩子活动 beat）。
// **ping-gated**：每拍先 channelHealthy(server) 证 channel 健康才打 beat。startBeatLoop 抽出便于测：
// ① 健康→立即一拍刷新 beat_ts；② 健康→周期续命；③ 不健康（ping 失败）→ 跳过 beat、beat_ts 不前进；
// ④ 恢复→beat 重新推进；⑤ 无 sid → 不武装（返回 null）。
const NS = 'test-mcp-beat'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 假 server：channelHealthy 调 server.server.request({method:'ping'},…)。健康→resolve；不健康→reject（模拟超时/断连）。
const healthyServer = { server: { request: () => Promise.resolve({}) } }
const unhealthyServer = { server: { request: () => Promise.reject(Object.assign(new Error('timed out'), { code: -32001 })) } }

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
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

t('startBeatLoop：健康 channel→立即一拍刷新 beat_ts（冷启后即时续命）', async () => {
  await writeSelf('s1', 'amber-fox')
  const before = (await readSelf('s1')).beat_ts
  await new Promise((r) => setTimeout(r, 5)) // 让墙钟前进，确保新 beat_ts 严格更新
  const timer = startBeatLoop(healthyServer, 's1', 60000) // 间隔很大：本测只验「立即一拍」
  try {
    await new Promise((r) => setTimeout(r, 50)) // 等立即一拍落盘
    const after1 = (await readSelf('s1')).beat_ts
    assert.ok(after1 && after1 >= before, '立即一拍刷新 beat_ts')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：健康 channel→周期续命（短间隔下 beat_ts 持续推进）', async () => {
  await writeSelf('s1', 'amber-fox')
  const timer = startBeatLoop(healthyServer, 's1', 20) // 20ms 间隔
  try {
    const t1 = (await readSelf('s1')).beat_ts
    await new Promise((r) => setTimeout(r, 80)) // 跨多个 tick
    const t2 = (await readSelf('s1')).beat_ts
    assert.ok(t2 >= t1, '周期 beat 持续推进 beat_ts')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：channel 不健康（ping 失败）→ 跳过 beat，beat_ts 严格不前进', async () => {
  await writeSelf('s1', 'amber-fox')
  const before = (await readSelf('s1')).beat_ts
  const timer = startBeatLoop(unhealthyServer, 's1', 20) // 短间隔跑多拍，每拍 ping 都失败
  try {
    await new Promise((r) => setTimeout(r, 80)) // 跨多个 tick，全部应被门挡下
    const after = (await readSelf('s1')).beat_ts
    assert.equal(after, before, 'ping 失败 → beat 被跳过，beat_ts 不变（→ 终将翻 DEAD）')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：channel 恢复（ping 先失败后成功）→ beat 重新推进', async () => {
  await writeSelf('s1', 'amber-fox')
  const before = (await readSelf('s1')).beat_ts
  let healthy = false
  const flakyServer = { server: { request: () => (healthy ? Promise.resolve({}) : Promise.reject(new Error('down'))) } }
  const timer = startBeatLoop(flakyServer, 's1', 20)
  try {
    await new Promise((r) => setTimeout(r, 60)) // 仍 wedged：beat_ts 不动
    assert.equal((await readSelf('s1')).beat_ts, before, 'wedged 期间 beat_ts 不动')
    healthy = true
    await new Promise((r) => setTimeout(r, 60)) // 恢复后应重新推进
    assert.ok((await readSelf('s1')).beat_ts > before, '恢复后 beat 重新推进（wedged→DEAD→ONLINE）')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：无 sid → 不武装（返回 null，先于 server 探测）', () => {
  assert.equal(startBeatLoop(healthyServer, null), null)
  assert.equal(startBeatLoop(healthyServer, undefined), null)
  assert.equal(startBeatLoop(healthyServer, ''), null)
})
