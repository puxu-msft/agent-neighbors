import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChanWatermark, writeChanWatermark, readHookWatermark, writeHookWatermark } from '../lib/cursor.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 广播双水位（channel-centric A1，§7 / CRITICAL A1）：chan/hook 两个**独立 KV 键**
// （bccur:chan:<sid> / bccur:hook:<sid>），单写者隔离。独立 namespace + flush 隔离。
const NS = 'test-cursor'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})
t('chan 未初始化 {broadcast:null}', async () => assert.deepEqual(await readChanWatermark('s1'), { broadcast: null }))
t('hook 未初始化 {broadcast:null}', async () => assert.deepEqual(await readHookWatermark('s1'), { broadcast: null }))
t('chan 写读往返', async () => { await writeChanWatermark('s1', { broadcast: '01A' }); assert.deepEqual(await readChanWatermark('s1'), { broadcast: '01A' }) })
t('hook 写读往返', async () => { await writeHookWatermark('s1', { broadcast: '01A' }); assert.deepEqual(await readHookWatermark('s1'), { broadcast: '01A' }) })
t('按 sid 隔离', async () => { await writeChanWatermark('s1', { broadcast: '01A' }); assert.deepEqual(await readChanWatermark('s2'), { broadcast: null }) })
// CRITICAL A1：chan 与 hook 是**两个独立 KV 键**——单写者写自己那键，绝不互相覆盖。
t('双水位拆两键：写 chan 不影响 hook，反之亦然（单写者隔离）', async () => {
  await writeChanWatermark('s1', { broadcast: 5 })
  await writeHookWatermark('s1', { broadcast: 9 })
  assert.deepEqual(await readChanWatermark('s1'), { broadcast: 5 }, 'chan 键独立保留')
  assert.deepEqual(await readHookWatermark('s1'), { broadcast: 9 }, 'hook 键独立保留（未被 chan 写覆盖）')
  // 再各写一次，互不串
  await writeChanWatermark('s1', { broadcast: 7 })
  assert.deepEqual(await readHookWatermark('s1'), { broadcast: 9 }, '写 chan 后 hook 仍为 9（两键物理隔离）')
})
