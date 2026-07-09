import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { requestSelfProbe, readSelfProbe, selfProbeKey } from '../lib/selfprobe.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

const NS = 'test-selfprobe'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)
const SID = 'S-selfprobe-1'

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

t('无标记时 readSelfProbe 返回 null', async () => {
  assert.equal(await readSelfProbe(SID), null)
})

t('requestSelfProbe 写入后 readSelfProbe 读回同一 ts', async () => {
  await requestSelfProbe(SID, 1000)
  assert.equal(await readSelfProbe(SID), 1000)
})

t('覆写为更大 ts 后读回新值', async () => {
  await requestSelfProbe(SID, 1000)
  await requestSelfProbe(SID, 2000)
  assert.equal(await readSelfProbe(SID), 2000)
})

t('标记带正的 TTL（自清、不留孤儿）', async () => {
  await requestSelfProbe(SID, 1000)
  const c = await getRedisClient()
  const ttl = await c.ttl(selfProbeKey(SID))
  assert.ok(ttl > 0 && ttl <= 3600, `ttl=${ttl} 应在 (0,3600]`)
})

t('sid 为空时 request/read 无副作用', async () => {
  await requestSelfProbe(null, 1000)
  assert.equal(await readSelfProbe(null), null)
})
