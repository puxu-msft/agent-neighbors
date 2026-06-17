// tests/contract/redis-migrate.test.mjs
// 端到端:fs 源 → redis 目标,经 migrateFsToRedis 真适配器。无 redis 则 skip。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateFsToRedis } from '../../scripts/migrate-fs-to-redis.mjs'
import { createFsMessageStore } from '../../lib/storage/fs/message.mjs'
import { createFsKvStore } from '../../lib/storage/fs/kv.mjs'
import { createRedisMessageStore } from '../../lib/storage/redis/message.mjs'
import { createRedisKvStore } from '../../lib/storage/redis/kv.mjs'
import { kvKey } from '../../lib/storage/keys.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-migrate'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
})

// 源用 fs(直读临时 NEIGHBORS_DIR);目标用 redis(同临时 namespace)。
function fsSource() { return { message: createFsMessageStore(), kv: createFsKvStore() } }
function redisTarget() { return { message: createRedisMessageStore(), kv: createRedisKvStore() } }

beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-src-')))
  process.env.NEIGHBORS_DIR = join(process.env.NEIGHBORS_PROJECT_DIR, '.claude', 'neighbors')
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  if (redisUp) await __flushRedisNamespace()
})

const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

t('fs→redis 端到端:广播保序、cur 保 claimed_ts、status 含 ts;重跑幂等', async () => {
  const src = fsSource()
  // 注:fs 适配器写源 NEIGHBORS_DIR;redis 适配器写目标 namespace。两者 env 已分别就位。
  await src.message.publish({ kind: 'broadcast' }, { id: '01HZA', from: 'a', body: 'first' })
  await src.message.publish({ kind: 'broadcast' }, { id: '01HZB', from: 'a', body: 'second' })
  await src.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'new' }, { id: '01N1', from: 'b', body: 'unread' })
  await src.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'cur' }, { id: '01C1', from: 'b', body: 'read', claimed_ts: '2026-06-01T00:00:00.000Z' })
  await src.kv.createIfAbsent(kvKey('status', 'amber-fox'), { alias: 'amber-fox', text: '干活', ts: '2026-06-03T00:00:00.000Z' })

  const report = await migrateFsToRedis({ source: fsSource(), target: redisTarget(), dryRun: false, log: () => {} })
  assert.deepEqual(report.broadcast, { migrated: 2, skipped: 0 })
  assert.deepEqual(report.inbox.new, { migrated: 1, skipped: 0 })
  assert.deepEqual(report.inbox.cur, { migrated: 1, skipped: 0 })
  assert.deepEqual(report.status, { migrated: 1, skipped: 0 })

  const tgt = redisTarget()
  const bc = await tgt.message.list({ kind: 'broadcast' })
  assert.deepEqual(bc.map((m) => m.id), ['01HZA', '01HZB'])
  assert.ok(bc.every((m) => typeof m._order === 'number'))
  const cur = await tgt.message.list({ kind: 'inbox', alias: 'amber-fox', box: 'cur' })
  assert.equal(cur[0].claimed_ts, '2026-06-01T00:00:00.000Z')
  assert.deepEqual(await tgt.kv.get(kvKey('status', 'amber-fox')), { alias: 'amber-fox', text: '干活', ts: '2026-06-03T00:00:00.000Z' })

  // 重跑幂等
  const second = await migrateFsToRedis({ source: fsSource(), target: redisTarget(), dryRun: false, log: () => {} })
  assert.deepEqual(second.broadcast, { migrated: 0, skipped: 2 })
  assert.deepEqual(second.inbox.new, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.inbox.cur, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.status, { migrated: 0, skipped: 1 })
})
