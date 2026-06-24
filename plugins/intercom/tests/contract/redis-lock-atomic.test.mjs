// tests/contract/redis-lock-atomic.test.mjs
// P6.1 回归：Redis LockStore.acquireExclusive 的原子提交（防跨进程双授）。
// 适配器层直测——steals 由测试直接控制（无需 liveness 种子），隔离「原子提交」这一保证：
//  · 单赢者竞争：N 个互相重叠（嵌套链）的并发 acquireExclusive、空 steals、空锁空间 → 恰 1 个 held。
//    若 scan 与 create 非原子（两次 RTT 可交错），多个会同时 held；单段 EVAL 原子性消除该窗口。
//  · overlap parity：conflict() 的 Lua 镜像与 lockoverlap.conflict 同语义（边界感知分段前缀）。
//  · 偷可回收（lease 守卫）/ lease 不匹配即活冲突 / 残留活冲突即中止 / 同 id reentrant 与异 holder。
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { getLockStore, __resetStores } from '../../lib/storage/index.mjs'
import { __closeRedis, __flushRedisNamespace, getRedisClient } from '../../lib/storage/redis/conn.mjs'

const NS = 'test-lock-atomic'
process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS

let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }

after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis' // 恢复测试基线 redis（bun 单进程：阶段1 后默认即 redis，显式钉住避免被前序文件残留污染）
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
})

beforeEach(async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})

const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 阶段5：holder 身份收口 sid——锁记录带 holder_sid（身份）+ holder_alias（展示）。本适配器层测试不区分二者，
// 用同一 holder 串同时充当 sid 与 alias（相等/重入判定按 holder_sid，与旧 holder_alias 测试同效）。
const rec = (id, canonical, holder, lease, ns = 'path') => ({
  resource: canonical, ns, holder_sid: holder, holder_alias: holder, acquired_ts: new Date(Date.now()).toISOString(), ttl_s: 0, lease,
})
const acq = (store, id, canonical, holder, steals = [], lease = `lease-${id}`, ns = 'path') =>
  store.acquireExclusive({ id, rec: rec(id, canonical, holder, lease, ns), canonical, holderSid: holder, steals })

t('单赢者：嵌套重叠链 N 并发 acquireExclusive → 恰 1 个 held（原子 scan+create）', async () => {
  const store = getLockStore()
  const chain = ['src/x', 'src/x/y', 'src/x/y/z', 'src/x/y/z/w', 'src/x/y/z/w/v'] // 链内任两条互为前缀 → 全两两冲突
  const results = await Promise.all(chain.map((c, i) => acq(store, `chain${i}`, c, `h${i}`)))
  const winners = results.filter((r) => r.held)
  assert.equal(winners.length, 1, `应恰 1 赢者，实得 ${winners.length}`)
  // 落盘核对：只有 1 个锁记录
  const locks = await store.list()
  assert.equal(locks.length, 1)
})

t('overlap parity：不冲突的同级不同名两条均 held（src/auth vs src/authx）', async () => {
  const store = getLockStore()
  const a = await acq(store, 'idA', 'src/auth', 'h1')
  const b = await acq(store, 'idB', 'src/authx', 'h2')
  assert.equal(a.held, true)
  assert.equal(b.held, true, 'src/authx 不是 src/auth 的分段前缀 → 不冲突 → 应 held')
})

t('overlap parity：父子冲突（src/auth vs src/auth/login）→ 第二者被挡', async () => {
  const store = getLockStore()
  const a = await acq(store, 'idA', 'src/auth', 'h1')
  assert.equal(a.held, true)
  const b = await acq(store, 'idB', 'src/auth/login', 'h2')
  assert.equal(b.held, false)
  assert.equal(b.holder, 'h1')
  assert.equal(b.conflictResource, 'src/auth')
})

// ns parity（Lua conflict 镜像 JS lockoverlap.conflict 的命名空间感知；真 Redis = 独立 oracle，非自洽）。
t('ns parity：同名 op 冲突（Lua conflict 精确名）→ 第二者被挡', async () => {
  const store = getLockStore()
  assert.equal((await acq(store, 'o1', 'deploy', 'h1', [], 'L1', 'op')).held, true)
  const b = await acq(store, 'o2', 'deploy', 'h2', [], 'L2', 'op')
  assert.equal(b.held, false, '同名 op 应冲突')
  assert.equal(b.holder, 'h1')
})
t('ns parity：异名 op 不冲突 + op 无前缀级联', async () => {
  const store = getLockStore()
  assert.equal((await acq(store, 'o1', 'deploy', 'h1', [], 'L1', 'op')).held, true)
  assert.equal((await acq(store, 'o2', 'migrate', 'h2', [], 'L2', 'op')).held, true, '异名 op 不冲突')
  assert.equal((await acq(store, 'o3', 'deploy.staging', 'h3', [], 'L3', 'op')).held, true, 'op 无前缀级联')
})
t('ns parity：跨命名空间 op/path 同名不冲突', async () => {
  const store = getLockStore()
  assert.equal((await acq(store, 'pp', 'deploy', 'h1', [], 'L1', 'path')).held, true)
  assert.equal((await acq(store, 'oo', 'deploy', 'h2', [], 'L2', 'op')).held, true, 'op:deploy 与 path:deploy 不冲突')
})
t('ns parity：旧记录无 ns 字段 → Lua 默认 path（与新 path 锁正常冲突）', async () => {
  const store = getLockStore()
  // 旧锁：rec 不含 ns 字段（模拟升级前记录）。Lua `rec.ns or 'path'` 应判其为 path → 与新 path 子区段冲突。
  // 阶段5：合法锁记录须带 holder_sid（身份字段，Lua guard 据此识别），同步带 holder_alias 展示。
  await store.tryCreate('legacy', { resource: 'src/auth', holder_sid: 'h1', holder_alias: 'h1', acquired_ts: new Date().toISOString(), ttl_s: 0, lease: 'L1' })
  const b = await acq(store, 'mine', 'src/auth/login', 'h2', [], 'L2', 'path')
  assert.equal(b.held, false, '旧无-ns 锁默认 path → 与新 path 锁冲突')
  assert.equal(b.holder, 'h1')
})

t('偷可回收：steals 含匹配 lease → 偷旧锁并建己 held；旧锁消失', async () => {
  const store = getLockStore()
  await store.tryCreate('old', rec('old', 'src/a', 'dead', 'L-old'))
  const r = await acq(store, 'new', 'src/a/b', 'h2', [{ id: 'old', lease: 'L-old' }])
  assert.equal(r.held, true)
  assert.equal(await store.read('old'), null, '旧锁应被偷走')
  assert.ok(await store.read('new'))
})

t('lease 不匹配：steals lease 错 → 不偷 → 视为活冲突 held=false', async () => {
  const store = getLockStore()
  await store.tryCreate('old', rec('old', 'src/a', 'h1', 'L-real'))
  const r = await acq(store, 'new', 'src/a/b', 'h2', [{ id: 'old', lease: 'L-WRONG' }])
  assert.equal(r.held, false)
  assert.equal(r.holder, 'h1')
  assert.ok(await store.read('old'), '旧锁不应被错 lease 偷走')
})

t('活冲突即中止：未传 steals 的重叠存量锁 → held=false 且不建己', async () => {
  const store = getLockStore()
  await store.tryCreate('inc', rec('inc', 'src/a', 'h1', 'L1'))
  const r = await acq(store, 'mine', 'src/a/deep', 'h2', [])
  assert.equal(r.held, false)
  assert.equal(r.holder, 'h1')
  assert.equal(await store.read('mine'), null, '冲突时不应建己锁')
})

t('同 canonical DEAD 旧锁可被偷：steals 含 myId 匹配 lease → 偷己旧锁建新 held', async () => {
  const store = getLockStore()
  await store.tryCreate('me', rec('me', 'src/r', 'dead', 'L-old'))
  // 同 id（同 canonical）的 DEAD 旧锁，作为 steals 传入 → 应被偷、再建新（不可因 id==myId 而漏偷）
  const r = await acq(store, 'me', 'src/r', 'h2', [{ id: 'me', lease: 'L-old' }])
  assert.equal(r.held, true)
  const cur = await store.read('me')
  assert.equal(cur.holder_alias, 'h2', '应为新持有者的新锁')
})

t('reentrant：同 id 同 holder 再取 → held reentrant', async () => {
  const store = getLockStore()
  await store.tryCreate('me', rec('me', 'src/r', 'h1', 'L1'))
  const r = await acq(store, 'me', 'src/r', 'h1', [])
  assert.equal(r.held, true)
  assert.equal(r.reentrant, true)
})

t('同 id 异 holder：sameId held=false 报现持有者', async () => {
  const store = getLockStore()
  await store.tryCreate('me', rec('me', 'src/r', 'h1', 'L1'))
  const r = await acq(store, 'me', 'src/r', 'h2', [])
  assert.equal(r.held, false)
  assert.equal(r.holder, 'h1')
})

t('异形记录跳过（有 resource 无 holder_sid，镜像 isLockRec）→ 重叠 acquire 仍 held（与 FS parity）', async () => {
  const store = getLockStore()
  // 半写/外部写：lock 前缀下一条有 resource 但缺 holder_sid（身份字段）的记录。JS isLockRec 丢弃它；
  // 若 Lua guard 不镜像（只查 resource）会把它当活冲突 → 域层 retry-exhausted。guard 修复后应跳过。
  await store.tryCreate('bad', { resource: 'src/a', lease: 'Lx', acquired_ts: new Date(Date.now()).toISOString(), ttl_s: 0 })
  const r = await acq(store, 'mine', 'src/a/b', 'h2', [])
  assert.equal(r.held, true, '异形记录应被跳过，不阻塞合法获取')
})
