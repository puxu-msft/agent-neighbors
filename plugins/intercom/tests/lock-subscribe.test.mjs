import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeSelf } from '../lib/identity.mjs'
import { canonicalizeTarget } from '../lib/paths.mjs'
import { lockSubscribe, lockUnsubscribe, listLockSubscribers, gcLockSubs, lockAcquire } from '../lib/locks.mjs'
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive, registerRaw } from './helpers.mjs'

// 独立 namespace：Redis 单后端下，同进程跑共享同一 DB，靠各自前缀隔离键空间；
// 每个测试前 flush 本前缀，避免锁/订阅状态跨测试、跨文件互相污染。
const NS = 'test-lock-subscribe'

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
  delete process.env.CLAUDE_CODE_SESSION_ID
  process.env.INTERCOM_ALIAS_TRIES = '1'
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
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

// ── 域层 ──
t('lockSubscribe / listLockSubscribers：登记活订阅者，FIFO 序', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const t = T({ path: 'src/auth' })
  await lockSubscribe(t.ns, t.canonical, { alias: 'jade-owl', sid: 'sB' }, 200)
  await lockSubscribe(t.ns, t.canonical, { alias: 'amber-fox', sid: 'sA' }, 100)
  const subs = await listLockSubscribers(t.ns, t.canonical)
  assert.deepEqual(subs.map((s) => s.alias), ['amber-fox', 'jade-owl'], 'FIFO：早订阅优先')
})
t('listLockSubscribers 滤 DEAD；gcLockSubs 清 DEAD 条目', async () => {
  await registerActive('amber-fox', 'sA')
  await writeSelf('sDead', 'ghost'); registerRaw('sDead', process.env.INTERCOM_PROJECT_DIR, 2 ** 30) // 死 pid
  const t = T({ path: 'src/auth' })
  await lockSubscribe(t.ns, t.canonical, { alias: 'amber-fox', sid: 'sA' }, 100)
  await lockSubscribe(t.ns, t.canonical, { alias: 'ghost', sid: 'sDead' }, 200)
  assert.deepEqual((await listLockSubscribers(t.ns, t.canonical)).map((s) => s.alias), ['amber-fox'], 'DEAD 订阅者被滤')
  await gcLockSubs()
  // gc 后 DEAD 条目物理清除（活订阅者保留）
  const { getLockStore } = await import('../lib/storage/index.mjs')
  const { lockId } = await import('../lib/locks.mjs')
  assert.deepEqual((await getLockStore().listSubscribers(lockId(t.ns, t.canonical))).map((s) => s.sid), ['sA'])
})
t('op 与 path 订阅独立（不同 lockId）', async () => {
  await registerActive('amber-fox', 'sA')
  const op = T({ op: 'deploy' }); const path = T({ path: 'deploy' })
  await lockSubscribe(op.ns, op.canonical, { alias: 'amber-fox', sid: 'sA' }, 100)
  assert.equal((await listLockSubscribers(op.ns, op.canonical)).length, 1)
  assert.equal((await listLockSubscribers(path.ns, path.canonical)).length, 0, 'path:deploy 无订阅者')
})

// ── 工具层（订阅不再写 .waits；唤醒靠 lock(wait) 同步 handler，订阅只供 release 枚举/交接） ──
t('action=subscribe：登记订阅（无 .waits 机械）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' })) // sA 持有
  const r = await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  assert.match(r, /已订阅/); assert.match(r, /src\/auth/)
  const t = T({ path: 'src/auth' })
  assert.deepEqual((await listLockSubscribers(t.ns, t.canonical)).map((s) => s.alias), ['jade-owl'])
})
t('subscribe 经 action:subscribe 标 async:true；lockSubscribe 缺省 async:false（向后兼容）', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB'); await registerActive('teal-lynx', 'sC')
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' })) // 独立异步订阅
  const t = T({ path: 'src/auth' })
  const sub = (await listLockSubscribers(t.ns, t.canonical)).find((s) => s.alias === 'jade-owl')
  assert.equal(sub.async, true, '独立 action:subscribe → async:true')
  // 直调缺省（模拟 wait 路径 / 遗留记录）→ async:false
  await lockSubscribe(t.ns, t.canonical, { alias: 'teal-lynx', sid: 'sC' }, 300)
  const def = (await listLockSubscribers(t.ns, t.canonical)).find((s) => s.alias === 'teal-lynx')
  assert.equal(def.async, false, '缺省 async:false（向后兼容，同 wait 语义）')
})
t('action=unsubscribe：移除订阅', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  const r = await asAlias('sB', () => handlers.lock({ action: 'unsubscribe', path: 'src/auth' }))
  assert.match(r, /取消订阅/)
  const t = T({ path: 'src/auth' })
  assert.deepEqual(await listLockSubscribers(t.ns, t.canonical), [])
})
t('list 活动资源锁区块显示活订阅者', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  await asAlias('sA', () => handlers.lock({ action: 'acquire', path: 'src/auth' }))
  await asAlias('sB', () => handlers.lock({ action: 'subscribe', path: 'src/auth' }))
  const l = await asAlias('sA', () => handlers.list({}))
  assert.match(l, /### 活动资源锁/, '有锁 → 渲染锁区块')
  assert.match(l, /jade-owl/, '订阅者出现在 list 锁区块')
})

// ── Task3：notify=one handoff 给 async:true 订阅者发 channel wake；chooseHandoffTarget 优先 async:false 活等待者 ──
t('handoff(notify=one) 给 async:true 订阅者投 wake:true 通知到其信箱', async () => {
  await registerActive('crimson-fox', 'sidH'); await registerActive('amber-fox', 'sidA')
  await asAlias('sidH', () => handlers.lock({ action: 'acquire', op: 'deploy' }))
  await asAlias('sidA', () => handlers.lock({ action: 'subscribe', op: 'deploy' })) // async:true idle 订阅
  await asAlias('sidH', () => handlers.lock({ action: 'release', op: 'deploy', notify: 'one' }))
  const { getMessageStore } = await import('../lib/storage/index.mjs')
  const inbox = await getMessageStore().list({ kind: 'inbox', sid: 'sidA', box: 'new' })
  assert.equal(inbox.length, 1, '被交接的异步订阅者应收到一条 wake 通知')
  assert.equal(inbox[0].wake, true, '通知须 wake:true(channel 唤醒 idle)')
  assert.match(inbox[0].body, /交接给你/)
})
t('handoff 优先把锁交给 async:false 活等待者，而非更早的 async:true idle 订阅者', async () => {
  await registerActive('crimson-fox', 'sidH'); await registerActive('amber-fox', 'sidA'); await registerActive('jade-owl', 'sidW')
  await asAlias('sidH', () => handlers.lock({ action: 'acquire', op: 'deploy' }))
  const tg = T({ op: 'deploy' })
  await lockSubscribe(tg.ns, tg.canonical, { alias: 'amber-fox', sid: 'sidA', async: true }, 100)  // idle 订阅(FIFO 靠前)
  await lockSubscribe(tg.ns, tg.canonical, { alias: 'jade-owl', sid: 'sidW', async: false }, 200)   // 活等待者(晚)
  await asAlias('sidH', () => handlers.lock({ action: 'release', op: 'deploy', notify: 'one' }))
  const { getLockStore } = await import('../lib/storage/index.mjs')
  const { lockId } = await import('../lib/locks.mjs')
  const rec = await getLockStore().read(lockId(tg.ns, tg.canonical))
  assert.equal(rec.holder_alias, 'jade-owl', '应优先交接给 async:false 活等待者(尽管 amber-fox 订阅更早)')
})

// ── Task4：notify=all release 唤醒所有 async:true 订阅者(跳过 async:false 等待者) ──
t('release(notify=all) 给每个 async:true 订阅者投 wake:true，跳过 async:false 等待者', async () => {
  await registerActive('crimson-fox', 'sidH'); await registerActive('amber-fox', 'sidA'); await registerActive('teal-lynx', 'sidB')
  await asAlias('sidH', () => handlers.lock({ action: 'acquire', op: 'deploy' }))
  const tg = T({ op: 'deploy' })
  await lockSubscribe(tg.ns, tg.canonical, { alias: 'amber-fox', sid: 'sidA', async: true })
  await lockSubscribe(tg.ns, tg.canonical, { alias: 'teal-lynx', sid: 'sidB', async: false })
  await asAlias('sidH', () => handlers.lock({ action: 'release', op: 'deploy', notify: 'all' }))
  const { getMessageStore } = await import('../lib/storage/index.mjs')
  const a = await getMessageStore().list({ kind: 'inbox', sid: 'sidA', box: 'new' })
  const b = await getMessageStore().list({ kind: 'inbox', sid: 'sidB', box: 'new' })
  assert.equal(a.length, 1, 'async:true 订阅者应被唤醒通知'); assert.equal(a[0].wake, true)
  assert.equal(b.length, 0, 'async:false 阻塞等待者由 WatchPort 自醒，不发冗余通知')
})

// ── Task5：lock(wait) 无自定超时 + 接 signal abort → 退订 + 优雅收尾 ──
t('lock(wait) 被 signal abort：finally 退订 + 返回 aborted 文案', async () => {
  await registerActive('crimson-fox', 'sidH'); await registerActive('amber-fox', 'sidA')
  await asAlias('sidH', () => handlers.lock({ action: 'acquire', op: 'deploy' })) // 别人持有 → 等待者阻塞
  const ac = new AbortController()
  const p = asAlias('sidA', () => handlers.lock({ action: 'acquire', op: 'deploy', wait: true }, ac.signal))
  await new Promise((r) => setTimeout(r, 100)) // 让它登记订阅 + 进入阻塞
  const tg = T({ op: 'deploy' })
  assert.equal((await listLockSubscribers(tg.ns, tg.canonical)).length, 1, '阻塞期间应有 1 个订阅')
  ac.abort()
  const out = await p
  assert.match(out, /取消/, 'abort 应返回 aborted 文案')
  assert.equal((await listLockSubscribers(tg.ns, tg.canonical)).length, 0, 'abort 后订阅应被 finally 清除（零孤儿）')
})
