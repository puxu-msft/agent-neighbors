import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalizeTarget } from '../lib/paths.mjs'
import { lockAcquire, lockRelease, lockHandoff, lockHeldByMe, listLockSubscribers, lockFree } from '../lib/locks.mjs'
import { settleWaits as settle, drainResolved } from '../lib/waits.mjs'
import { handlers } from '../mcp/neighbors-server.impl.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

// 独立 namespace：Redis 单后端下，同进程跑共享同一 DB，靠各自前缀隔离键空间；
// 每个测试前 flush 本前缀，避免锁/订阅/handoff 状态跨测试、跨文件互相污染。
const NS = 'test-lock-handoff'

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
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR; delete process.env.CLAUDE_CODE_SESSION_ID
  process.env.NEIGHBORS_ALIAS_TRIES = '1'; process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => { delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.NEIGHBORS_ALIAS_TRIES; delete process.env.NEIGHBORS_ALIAS_GAP_MS })
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

const T = (raw) => canonicalizeTarget(raw)
async function asAlias(sid, fn) { process.env.CLAUDE_CODE_SESSION_ID = sid; try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID } }
const deps = { lockFree, lockHeldByMe, hasReply: async () => false, hasFromAfter: async () => false }

// ── 域层 handoff / lockHeldByMe ──
t('lockHandoff：holder 改变；lockHeldByMe 反映新持有者', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await lockAcquire(t.ns, t.canonical, 'amber-fox')
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'amber-fox'), true)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'jade-owl'), false)
  const h = await lockHandoff(t.ns, t.canonical, 'amber-fox', 'jade-owl')
  assert.equal(h.handed, true)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'jade-owl'), true, '交接后 jade-owl 持有')
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'amber-fox'), false)
})
t('lockHandoff：非当前 holder 发起 → {handed:false}', async () => {
  await registerActive('amber-fox', 'sA')
  const t = T({ path: 'src/auth' })
  await lockAcquire(t.ns, t.canonical, 'amber-fox')
  assert.equal((await lockHandoff(t.ns, t.canonical, 'someone-else', 'jade-owl')).handed, false)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'amber-fox'), true, '不变')
})

// ── 唤醒谓词：settleWaits 区分 handed / maybe-free ──
t('settleWaits：锁交接给我 → outcome=handed（非去重抢）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' })) // sB 武装 lock-free wait + 订阅
  await lockHandoff(t.ns, t.canonical, 'amber-fox', 'jade-owl') // 交接给 sB 的别名
  const { woke } = await settle('sB', 'jade-owl', deps)
  assert.equal(woke, true)
  const [marker] = await drainResolved('sB')
  assert.equal(marker.outcome, 'handed', '被交接者收到 handed，不是 maybe-free')
})
t('settleWaits：锁释放（非交接）→ outcome=maybe-free', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'all' }))
  const { woke } = await settle('sB', 'jade-owl', deps)
  assert.equal(woke, true)
  const [marker] = await drainResolved('sB')
  assert.equal(marker.outcome, 'maybe-free', '锁释放 → 重抢')
})

// ── server notify ──
t('release notify=one to=X → 交接给 X；X 持有、订阅清；释放方得"已交接"', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  const out = await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'one', to: 'jade-owl' }))
  assert.match(out, /交接给 jade-owl|已把/)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'jade-owl'), true, 'jade-owl 现持有')
  assert.deepEqual(await listLockSubscribers(t.ns, t.canonical), [], '被交接者移出订阅')
})
t('release notify=one 无合格订阅者 → 退化 all（锁释放）', async () => {
  await registerActive('amber-fox', 'sA')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  const out = await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'one' }))
  assert.match(out, /已释放/)
  assert.equal(await lockFree(t.ns, t.canonical), true, '退化 all：锁已释放')
})
t('release notify=all（默认）→ 释放 + 清所有订阅', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB'); await registerActive('teal-cat', 'sC')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  await asAlias('sC', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth' }))
  assert.equal(await lockFree(t.ns, t.canonical), true)
  assert.deepEqual(await listLockSubscribers(t.ns, t.canonical), [], 'notify=all 清所有订阅')
})
