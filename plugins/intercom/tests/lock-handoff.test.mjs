import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalizeTarget } from '../lib/paths.mjs'
import { lockAcquire, lockRelease, lockHandoff, lockHeldByMe, listLockSubscribers, lockFree, lockSubscribe } from '../lib/locks.mjs'
import { handlers } from '../mcp/intercom-server.impl.mjs'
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
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR; delete process.env.CLAUDE_CODE_SESSION_ID
  process.env.INTERCOM_ALIAS_TRIES = '1'; process.env.INTERCOM_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => { delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.INTERCOM_ALIAS_TRIES; delete process.env.INTERCOM_ALIAS_GAP_MS })
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

const T = (raw) => canonicalizeTarget(raw)
async function asAlias(sid, fn) { process.env.CLAUDE_CODE_SESSION_ID = sid; try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID } }

// ── 域层 handoff / lockHeldByMe ──
// 阶段5：holder 身份收口 sid——lockAcquire 收 holder={sid,alias}；lockHeldByMe 按 sid；lockHandoff(ns,canonical,fromSid,{sid,alias})。
t('lockHandoff：holder 改变；lockHeldByMe 反映新持有者', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await lockAcquire(t.ns, t.canonical, { sid: 'sA', alias: 'amber-fox' })
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sA'), true)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), false)
  const h = await lockHandoff(t.ns, t.canonical, 'sA', { sid: 'sB', alias: 'jade-owl' })
  assert.equal(h.handed, true)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), true, '交接后 jade-owl(sB) 持有')
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sA'), false)
})
t('lockHandoff：非当前 holder 发起 → {handed:false}', async () => {
  await registerActive('amber-fox', 'sA')
  const t = T({ path: 'src/auth' })
  await lockAcquire(t.ns, t.canonical, { sid: 'sA', alias: 'amber-fox' })
  assert.equal((await lockHandoff(t.ns, t.canonical, 'sOther', { sid: 'sB', alias: 'jade-owl' })).handed, false)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sA'), true, '不变')
})

// ── 同步等待谓词：被交接者醒来 lockHeldByMe 命中（不重抢）vs notify=all 后 lockFree 命中（重抢） ──
// （lock(wait) 同步 handler 的谓词 = lockHeldByMe(me) ∨ lockFree；此处直测两分支的真值，不跑真阻塞。）
t('handoff 后被交接者 lockHeldByMe 命中（同步 handler 据此返 ✅ 不重抢）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await lockSubscribe(t.ns, t.canonical, { alias: 'jade-owl', sid: 'sB' }) // sB 登记在等者
  await lockHandoff(t.ns, t.canonical, 'sA', { sid: 'sB', alias: 'jade-owl' }) // 交接给 sB
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), true, '被交接者谓词命中 → 已持有、不重抢')
  assert.equal(await lockFree(t.ns, t.canonical), false, '锁未空（已易主），lockFree 分支不命中')
})
t('notify=all 释放后 lockFree 命中（同步 handler 据此重抢，惊群但无双授）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'all' }))
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), false, '非交接 → 未持有')
  assert.equal(await lockFree(t.ns, t.canonical), true, '锁释放 → lockFree 命中（醒来重抢）')
})

// ── server notify ──
t('release notify=one to=X → 交接给 X；X 持有、订阅清；释放方得"已交接"', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  const out = await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'one', to: 'jade-owl' }))
  assert.match(out, /交接给 jade-owl|已把/)
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), true, 'jade-owl(sB) 现持有')
  assert.deepEqual(await listLockSubscribers(t.ns, t.canonical), [], '被交接者移出订阅')
  // 交接给独立(action:subscribe → async:true)idle 订阅者后，应有 wake:true 通知投到其信箱（stranding 修复）。
  const { getMessageStore } = await import('../lib/storage/index.mjs')
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sB', box: 'new' })
  assert.equal(inbox.length, 1, '被交接的 idle 订阅者现会收到 wake 通知（不再 stranding）')
  assert.equal(inbox[0].wake, true, '通知须 wake:true')
  assert.match(inbox[0].body, /交接给你/)
})
t('release notify=one to=<sid>（身份输入）→ 按 sid 匹配订阅者交接', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  // to 填 jade-owl 的 sid（s B）而非别名 → chooseHandoffTarget 按 s.sid 匹配
  const out = await asAlias('sA', () => handlers.lock({ action: 'release', path: 'src/auth', notify: 'one', to: 'sB' }))
  assert.match(out, /交接给 jade-owl|已把/, 'to=sid → 交接给该订阅者（展示别名）')
  assert.equal(await lockHeldByMe(t.ns, t.canonical, 'sB'), true, 'jade-owl(sB) 现持有')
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
