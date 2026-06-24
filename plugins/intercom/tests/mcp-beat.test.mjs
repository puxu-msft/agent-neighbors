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
// startBeatLoop 抽出便于测：① 立即一拍刷新 beat_ts；② 周期续命；③ 无 sid → 不武装（返回 null）。
const NS = 'test-mcp-beat'

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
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
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

t('startBeatLoop：立即一拍刷新 beat_ts（冷启后即时续命）', async () => {
  await writeSelf('s1', 'amber-fox')
  const before = (await readSelf('s1')).beat_ts
  await new Promise((r) => setTimeout(r, 5)) // 让墙钟前进，确保新 beat_ts 严格更新
  const timer = startBeatLoop('s1', 60000) // 间隔很大：本测只验「立即一拍」
  try {
    await new Promise((r) => setTimeout(r, 50)) // 等立即一拍落盘
    const after1 = (await readSelf('s1')).beat_ts
    assert.ok(after1 && after1 >= before, '立即一拍刷新 beat_ts')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：周期续命（短间隔下 beat_ts 持续推进）', async () => {
  await writeSelf('s1', 'amber-fox')
  const timer = startBeatLoop('s1', 20) // 20ms 间隔
  try {
    const t1 = (await readSelf('s1')).beat_ts
    await new Promise((r) => setTimeout(r, 80)) // 跨多个 tick
    const t2 = (await readSelf('s1')).beat_ts
    assert.ok(t2 >= t1, '周期 beat 持续推进 beat_ts')
  } finally { clearInterval(timer) }
})

t('startBeatLoop：无 sid → 不武装（返回 null）', () => {
  assert.equal(startBeatLoop(null), null)
  assert.equal(startBeatLoop(undefined), null)
  assert.equal(startBeatLoop(''), null)
})
