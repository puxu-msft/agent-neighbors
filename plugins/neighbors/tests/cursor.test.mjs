import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCursor, writeCursor } from '../lib/cursor.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 独立 namespace + flush 隔离（Redis 单后端：cursor 经 KV 端口，跨测试须清前缀避免污染）。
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
t('未初始化 {broadcast:null}', async () => assert.deepEqual(await readCursor('s1'), { broadcast: null }))
t('写读往返', async () => { await writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(await readCursor('s1'), { broadcast: '01A' }) })
t('按 sid 隔离', async () => { await writeCursor('s1', { broadcast: '01A' }); assert.deepEqual(await readCursor('s2'), { broadcast: null }) })
