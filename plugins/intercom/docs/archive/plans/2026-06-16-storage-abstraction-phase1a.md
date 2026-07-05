# Storage Abstraction — Plan 1A: Foundations + FS Adapters + Contract Tests

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划引入存储端口抽象（当时 5 个端口）+ 文件系统（FS）后端适配器 + 可复用契约测试，为后续 Redis 化与消费者切换铺路。
> **现状：部分沿用、部分被取代——端口抽象主线已实现且当前（现为 6 端口），但本计划的 FS 适配器、`common/lib/storage/` 路径、`KVStore`/`LivenessStore` 端口与「阶段 1 仅 fs」均已被取代。** 阶段1 收口后 **Redis 成为唯一后端、FS 后端整体删除**；端口降为 6（`KVStore`→内部 `kvbase`、`LivenessStore`→并入 `SessionStore`）；`common/lib/`→`plugins/intercom/lib/`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：FS 适配器（`storage/fs/*.mjs`）、`common/lib/storage/`、`KVStore`/`LivenessStore` 端口、`broadcastDir()` 等 FS 路径——均不再适用。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ~~Introduce five storage ports (Message/Lock/KV/Liveness/Watch) with filesystem-backed adapters~~ (现：端口降为 6——`KVStore` 降为内部 `kvbase`、`LivenessStore` 并入 `SessionStore`；FS 后端已整体删除，唯一后端为 Redis) and per-port contract tests, without rewiring any production consumer yet.

**Architecture:** New `common/lib/storage/` package: a logical-key vocabulary (`keys.mjs`), a per-key async mutex (`mutex.mjs`), five FS adapters under `storage/fs/`, and a backend factory (`storage/index.mjs`, FS-only in this plan; rejects `redis` until Plan 2). Adapters are thin async wrappers over the proven primitives in `store.mjs`/`paths.mjs`, exposing the *semantic* port API (incl. `seq`-agnostic ordering token `_order`, lease-guarded `steal`, single-clock `freshness`, `patch`/`casNumber`/`incr`). Contract tests are written as reusable functions so Plan 2 can replay them against Redis.

**Tech Stack:** Node.js ESM (`type: module`), `node:test` + `node:assert/strict`, `node:fs` (sync APIs wrapped in async). No new dependencies.

**Scope boundary:** This plan does NOT modify any existing consumer (`locks.mjs`, `deliver.mjs`, hooks, etc.). The existing test suite must stay green throughout — these are purely additive files. Consumer cutover is Plan 1B.

---

## Port Interfaces (shared types — referenced by every task)

```text
MessageStore:
  publish(channel, msg)        -> Promise<{order:string}>   // writes msg; returns its ordering token
  list(channel)                -> Promise<msg[]>            // ascending by _order; each msg carries _order; skips corrupt; never throws
  maxId(channel)               -> Promise<string|null>      // max ordering token in channel
  claim(alias, id)             -> Promise<boolean>          // inbox new->cur, single-winner; stamps claimed_ts
  // channel = {kind:'broadcast'} | {kind:'inbox', alias, box?:'new'|'cur'}  (box defaults 'new')
  // FS ordering token = msg.id (single-clock). Redis (Plan 2) = server seq.

LockStore:
  tryCreate(id, rec)           -> Promise<boolean>          // create-if-absent (sole winner arbiter)
  read(id)                     -> Promise<object|null>
  list()                       -> Promise<Array<{id, ...rec}>>   // skips corrupt; never throws
  remove(id, lease)            -> Promise<void>             // release; no-op unless rec.lease === lease (lease nullish = force)
  steal(id, lease)             -> Promise<void>             // idempotent ensure-gone of the observed generation; lease-guarded

KVStore:
  get(key)                     -> Promise<object|null>
  put(key, obj)                -> Promise<void>             // atomic overwrite
  patch(key, fields)           -> Promise<void>             // field-merge (mutex-serialized on FS)
  casNumber(key, field, expect, next) -> Promise<boolean>  // set field=next iff current===expect
  incr(key, field)             -> Promise<number>           // field += 1, returns new value
  delete(key)                  -> Promise<void>
  list(ns)                     -> Promise<Array<{id, obj}>> // ns in {'self','status'}; skips corrupt
  // key = {ns, id}, ns in {self,cursor,chan,cont,status}

LivenessStore:
  beat(sid, fields?)           -> Promise<void>             // patch .self with fields + authoritative beat_ts; no-op if .self absent
  freshness(sid)               -> Promise<number|null>      // ageMs since last beat (single clock); null if no record
  listFresh()                  -> Promise<Array<{sid, alias, beat_ts, ageMs}>>

WatchPort:
  waitForChange({targets, predicate, onTick, tickMs, timeoutMs, signal}) -> Promise<{why}>
  // why in: 'preexisting' | 'change' | 'timeout' | 'aborted' | <onTick early-exit string>
  // targets = dir paths (FS). predicate() truthy => resolve 'change' (pre-arm => 'preexisting').
  // onTick() returning a truthy string => resolve with that why.
```

## File Structure

```text
common/lib/storage/
  keys.mjs            # namespace vocabulary + validation + redisKey() encoder (for Plan 2)
  mutex.mjs           # withKeyLock(key, fn): per-key async serialization
  index.mjs           # factory: getMessageStore/getLockStore/getKvStore/getLivenessStore/getWatchPort + __resetStores
  fs/
    message.mjs       # createFsMessageStore()
    lock.mjs          # createFsLockStore()
    kv.mjs            # createFsKvStore()
    liveness.mjs      # createFsLivenessStore()
    watch.mjs         # createFsWatchPort()
tests/contract/
  kv-contract.mjs        # reusable assertions, exported fn
  message-contract.mjs
  lock-contract.mjs
  liveness-contract.mjs
  watch-contract.mjs
  fs-kv.test.mjs         # wires FS adapter into kv-contract
  fs-message.test.mjs
  fs-lock.test.mjs
  fs-liveness.test.mjs
  fs-watch.test.mjs
tests/
  storage-keys.test.mjs
  storage-mutex.test.mjs
  storage-factory.test.mjs
```

---

## Task 1: `keys.mjs` — namespace vocabulary

**Files:**
- Create: `common/lib/storage/keys.mjs`
- Test: `tests/storage-keys.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// tests/storage-keys.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NS, kvKey, redisKey } from '../common/lib/storage/keys.mjs'

test('kvKey 接受已知 namespace + 非空 id', () => {
  assert.deepEqual(kvKey(NS.cursor, 's1'), { ns: 'cursor', id: 's1' })
})
test('kvKey 拒绝未知 namespace', () => {
  assert.throws(() => kvKey('bogus', 's1'), /namespace/)
})
test('kvKey 拒绝空 id', () => {
  assert.throws(() => kvKey(NS.self, ''), /id/)
})
test('redisKey 编码 prefix:kv:ns:id', () => {
  assert.equal(redisKey('neighbors:{abc}', 'cursor', 's1'), 'neighbors:{abc}:kv:cursor:s1')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/storage-keys.test.mjs`
Expected: FAIL — `Cannot find module '.../storage/keys.mjs'`

- [ ] **Step 3: Write minimal implementation**

```js
// common/lib/storage/keys.mjs
// 逻辑键词汇：阶段 1 锁定 namespace 与 Redis 键编码（FS 适配器按 ns 映射到既有路径）。
export const NS = Object.freeze({ self: 'self', cursor: 'cursor', chan: 'chan', cont: 'cont', status: 'status' })

export function kvKey(ns, id) {
  if (!Object.values(NS).includes(ns)) throw new Error(`未知 KV namespace：${ns}`)
  if (typeof id !== 'string' || !id) throw new Error('KV id 必须是非空字符串')
  return { ns, id }
}
// Redis 键编码（供阶段 2；阶段 1 仅锁定词汇与格式，不被 FS 适配器使用）。
export function redisKey(prefix, ns, id) { return `${prefix}:kv:${ns}:${id}` }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/storage-keys.test.mjs`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/keys.mjs tests/storage-keys.test.mjs
git commit -m "feat(storage): 逻辑键 namespace 词汇 + Redis 键编码"
```

---

## Task 2: `mutex.mjs` — per-key async serialization

**Files:**
- Create: `common/lib/storage/mutex.mjs`
- Test: `tests/storage-mutex.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// tests/storage-mutex.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withKeyLock } from '../common/lib/storage/mutex.mjs'

const tick = () => new Promise((r) => setTimeout(r, 5))

test('同一 key：交错调用被串行化（无重叠）', async () => {
  const events = []
  const job = (n) => withKeyLock('k', async () => { events.push(`s${n}`); await tick(); events.push(`e${n}`) })
  await Promise.all([job(1), job(2)])
  // 串行：s1 e1 s2 e2（绝不 s1 s2 e1 e2）
  assert.deepEqual(events, ['s1', 'e1', 's2', 'e2'])
})
test('不同 key：可并发重叠', async () => {
  const events = []
  const job = (k, n) => withKeyLock(k, async () => { events.push(`s${n}`); await tick(); events.push(`e${n}`) })
  await Promise.all([job('a', 1), job('b', 2)])
  // 并发：两个 s 先于两个 e
  assert.equal(events.indexOf('s2') < events.indexOf('e1'), true)
})
test('回调抛错不会卡死后续同 key 调用', async () => {
  await assert.rejects(withKeyLock('x', async () => { throw new Error('boom') }), /boom/)
  const r = await withKeyLock('x', async () => 42)
  assert.equal(r, 42)
})
test('返回回调的返回值', async () => {
  assert.equal(await withKeyLock('r', async () => 7), 7)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/storage-mutex.test.mjs`
Expected: FAIL — module not found

- [ ] **Step 3: Write minimal implementation**

```js
// common/lib/storage/mutex.mjs
// 每 key 的进程内异步互斥：把同一 key 的回调按到达序串行（消除 §5.1 异步让步点引入的交错）。
// 不同 key 互不阻塞。回调抛错只影响该次调用，不卡死后续。
const tails = new Map()

export async function withKeyLock(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve()
  let release
  const mine = new Promise((res) => { release = res })
  tails.set(key, mine)
  try { await prev } catch { /* 前序错误不阻断排队 */ }
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(key) === mine) tails.delete(key)
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/storage-mutex.test.mjs`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/mutex.mjs tests/storage-mutex.test.mjs
git commit -m "feat(storage): 每 key 异步互斥 withKeyLock"
```

---

## Task 3: KVStore FS adapter + contract

**Files:**
- Create: `common/lib/storage/fs/kv.mjs`
- Create: `tests/contract/kv-contract.mjs`
- Test: `tests/contract/fs-kv.test.mjs`

- [ ] **Step 1: Write the reusable contract**

```js
// tests/contract/kv-contract.mjs
import assert from 'node:assert/strict'

// getStore: () => KVStore（每个 test 前已切换到隔离环境）
export function kvContract(test, label, getStore) {
  test(`[${label}] put/get 往返；get 缺失返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.get({ ns: 'cursor', id: 's1' }), null)
    await s.put({ ns: 'cursor', id: 's1' }, { broadcast: '01A' })
    assert.deepEqual(await s.get({ ns: 'cursor', id: 's1' }), { broadcast: '01A' })
  })
  test(`[${label}] patch 字段合并，保留其它字段`, async () => {
    const s = getStore()
    await s.put({ ns: 'self', id: 's1' }, { alias: 'a', session_id: 's1' })
    await s.patch({ ns: 'self', id: 's1' }, { state: 'active' })
    assert.deepEqual(await s.get({ ns: 'self', id: 's1' }), { alias: 'a', session_id: 's1', state: 'active' })
  })
  test(`[${label}] casNumber 仅在期望值匹配时写入`, async () => {
    const s = getStore()
    await s.put({ ns: 'cursor', id: 's1' }, { broadcast: 5 })
    assert.equal(await s.casNumber({ ns: 'cursor', id: 's1' }, 'broadcast', 5, 9), true)
    assert.equal((await s.get({ ns: 'cursor', id: 's1' })).broadcast, 9)
    assert.equal(await s.casNumber({ ns: 'cursor', id: 's1' }, 'broadcast', 5, 1), false)
    assert.equal((await s.get({ ns: 'cursor', id: 's1' })).broadcast, 9)
  })
  test(`[${label}] incr 从缺失起算为 1，再增为 2`, async () => {
    const s = getStore()
    assert.equal(await s.incr({ ns: 'cont', id: 's1' }, 'n'), 1)
    assert.equal(await s.incr({ ns: 'cont', id: 's1' }, 'n'), 2)
  })
  test(`[${label}] delete 后 get 为 null`, async () => {
    const s = getStore()
    await s.put({ ns: 'status', id: 'a' }, { text: 'hi' })
    await s.delete({ ns: 'status', id: 'a' })
    assert.equal(await s.get({ ns: 'status', id: 'a' }), null)
  })
  test(`[${label}] list 枚举 namespace 下记录`, async () => {
    const s = getStore()
    await s.put({ ns: 'status', id: 'a' }, { text: 'x' })
    await s.put({ ns: 'status', id: 'b' }, { text: 'y' })
    const ids = (await s.list('status')).map((e) => e.id).sort()
    assert.deepEqual(ids, ['a', 'b'])
  })
}
```

- [ ] **Step 2: Write the FS wirer test (fails first)**

```js
// tests/contract/fs-kv.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { kvContract } from './kv-contract.mjs'
import { getKvStore, __resetStores } from '../../common/lib/storage/index.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-kv-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
kvContract(test, 'fs', () => getKvStore())
```

- [ ] **Step 3: Run to verify it fails**

Run: `node --test tests/contract/fs-kv.test.mjs`
Expected: FAIL — `index.mjs` / `fs/kv.mjs` not found (Task 8 provides the factory; until then expect module-not-found)

- [ ] **Step 4: Write the FS KV adapter**

```js
// common/lib/storage/fs/kv.mjs
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from '../../store.mjs'
import { selfFile, cursorFile, chanCursorFile, contFile, statusFile, neighborsDir } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

function fileFor({ ns, id }) {
  switch (ns) {
    case 'self': return selfFile(id)
    case 'cursor': return cursorFile(id)
    case 'chan': return chanCursorFile(id)
    case 'cont': return contFile(id)
    case 'status': return statusFile(id)
    default: throw new Error(`未知 KV namespace：${ns}`)
  }
}
function dirFor(ns) {
  if (ns === 'self') return join(neighborsDir(), '.self')
  if (ns === 'status') return join(neighborsDir(), 'status')
  throw new Error(`namespace 不支持 list：${ns}`)
}
const lockId = (k) => `kv:${k.ns}:${k.id}`

export function createFsKvStore() {
  return {
    async get(key) { return readJson(fileFor(key)) },
    async put(key, obj) { atomicWriteJson(fileFor(key), obj) },
    async delete(key) { try { unlinkSync(fileFor(key)) } catch { /* 不存在忽略 */ } },
    async patch(key, fields) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        atomicWriteJson(fileFor(key), { ...cur, ...fields })
      })
    },
    async casNumber(key, field, expect, next) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        if ((cur[field] ?? null) !== expect) return false
        atomicWriteJson(fileFor(key), { ...cur, [field]: next })
        return true
      })
    },
    async incr(key, field) {
      return withKeyLock(lockId(key), () => {
        const cur = readJson(fileFor(key)) || {}
        const n = (Number.isFinite(cur[field]) ? cur[field] : 0) + 1
        atomicWriteJson(fileFor(key), { ...cur, [field]: n })
        return n
      })
    },
    async list(ns) {
      let names
      try { names = readdirSync(dirFor(ns)) } catch { return [] }
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const obj = readJson(join(dirFor(ns), n))
        if (obj) out.push({ id: n.slice(0, -5), obj })
      }
      return out
    },
  }
}
```

> Note: this adapter is exercised only after Task 8 creates `index.mjs`. Steps 3 will keep failing on the missing factory import until Task 8; that is expected and is resolved there.

- [ ] **Step 5: Commit (adapter + contract; test goes green after Task 8)**

```bash
git add common/lib/storage/fs/kv.mjs tests/contract/kv-contract.mjs tests/contract/fs-kv.test.mjs
git commit -m "feat(storage): FS KVStore 适配器 + KV 契约"
```

---

## Task 4: MessageStore FS adapter + contract

**Files:**
- Create: `common/lib/storage/fs/message.mjs`
- Create: `tests/contract/message-contract.mjs`
- Test: `tests/contract/fs-message.test.mjs`

- [ ] **Step 1: Write the reusable contract**

```js
// tests/contract/message-contract.mjs
import assert from 'node:assert/strict'

export function messageContract(test, label, getStore) {
  const B = { kind: 'broadcast' }
  test(`[${label}] publish 返回 order；list 按 _order 升序`, async () => {
    const s = getStore()
    await s.publish(B, { id: '01B', from: 'x', body: 'two' })
    await s.publish(B, { id: '01A', from: 'x', body: 'one' })
    assert.deepEqual((await s.list(B)).map((m) => m._order), ['01A', '01B'])
  })
  test(`[${label}] maxId 返回最大 order；空通道返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.maxId(B), null)
    await s.publish(B, { id: '01A', from: 'x', body: 'a' })
    assert.equal(await s.maxId(B), '01A')
  })
  test(`[${label}] claim 单一胜出者：new→cur，二次 claim 为 false`, async () => {
    const s = getStore()
    const inboxNew = { kind: 'inbox', alias: 'bob', box: 'new' }
    const inboxCur = { kind: 'inbox', alias: 'bob', box: 'cur' }
    await s.publish(inboxNew, { id: '01A', from: 'x', body: 'hi' })
    assert.equal(await s.claim('bob', '01A'), true)
    assert.equal(await s.claim('bob', '01A'), false)
    assert.deepEqual((await s.list(inboxNew)).map((m) => m.id), [])
    const cur = await s.list(inboxCur)
    assert.deepEqual(cur.map((m) => m.id), ['01A'])
    assert.ok(cur[0].claimed_ts, 'claim 应盖 claimed_ts')
  })
  test(`[${label}] list 跳过坏记录、永不抛`, async () => {
    const s = getStore()
    await s.publish(B, { id: '01A', from: 'x', body: 'ok' })
    // 注入坏文件由 FS wirer 负责（见 fs-message.test.mjs）；此处仅断言已写记录可列
    assert.equal((await s.list(B)).length >= 1, true)
  })
}
```

- [ ] **Step 2: Write the FS wirer test**

```js
// tests/contract/fs-message.test.mjs
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { messageContract } from './message-contract.mjs'
import { getMessageStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { broadcastDir } from '../../common/lib/paths.mjs'
import { ensureDirs } from '../../common/lib/paths.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-msg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
  ensureDirs()
})
messageContract(test, 'fs', () => getMessageStore())

test('[fs] list 跳过坏 JSON 文件，不抛', async () => {
  const s = getMessageStore()
  await s.publish({ kind: 'broadcast' }, { id: '01A', from: 'x', body: 'ok' })
  writeFileSync(join(broadcastDir(), '01B.json'), '{bad json')
  const got = await s.list({ kind: 'broadcast' })
  assert.deepEqual(got.map((m) => m.id), ['01A'])
})
```

- [ ] **Step 3: Run to verify it fails**

Run: `node --test tests/contract/fs-message.test.mjs`
Expected: FAIL — factory/adapter not yet present (resolved at Task 8)

- [ ] **Step 4: Write the FS MessageStore adapter**

```js
// common/lib/storage/fs/message.mjs
import { join } from 'node:path'
import { writeMessage, listMessages, moveMessage, maxId, readJson, atomicWriteJson } from '../../store.mjs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxCur, inboxTmp } from '../../paths.mjs'

function loc(channel) {
  if (channel.kind === 'broadcast') return { dir: broadcastDir(), tmp: broadcastTmpDir() }
  if (channel.kind === 'inbox') {
    const box = channel.box || 'new'
    return { dir: box === 'cur' ? inboxCur(channel.alias) : inboxNew(channel.alias), tmp: inboxTmp(channel.alias) }
  }
  throw new Error(`未知 channel：${JSON.stringify(channel)}`)
}

export function createFsMessageStore() {
  return {
    // FS 排序令牌 = msg.id（单机单时钟）。返回 order 以统一契约（Redis 阶段返回 seq）。
    async publish(channel, msg) { const { dir, tmp } = loc(channel); writeMessage(dir, tmp, msg); return { order: msg.id } },
    async list(channel) { const { dir } = loc(channel); return listMessages(dir).map((m) => ({ ...m, _order: m.id })) },
    async maxId(channel) { const { dir } = loc(channel); return maxId(dir) },
    async claim(alias, id) {
      const ok = moveMessage(inboxNew(alias), inboxCur(alias), id) // 原子 rename：单一胜出者
      if (!ok) return false
      try { // 胜出者补盖 claimed_ts（缺失时）
        const p = join(inboxCur(alias), `${id}.json`)
        const m = readJson(p)
        if (m && !m.claimed_ts) atomicWriteJson(p, { ...m, claimed_ts: new Date().toISOString() })
      } catch { /* best-effort；GC 迁移期对缺失 claimed_ts 回退 mtime */ }
      return true
    },
  }
}
```

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/fs/message.mjs tests/contract/message-contract.mjs tests/contract/fs-message.test.mjs
git commit -m "feat(storage): FS MessageStore 适配器 + 消息契约（order 令牌、claim 单胜出+claimed_ts）"
```

---

## Task 5: LockStore FS adapter + contract

**Files:**
- Create: `common/lib/storage/fs/lock.mjs`
- Create: `tests/contract/lock-contract.mjs`
- Test: `tests/contract/fs-lock.test.mjs`

- [ ] **Step 1: Write the reusable contract**

```js
// tests/contract/lock-contract.mjs
import assert from 'node:assert/strict'

export function lockContract(test, label, getStore) {
  test(`[${label}] tryCreate 首建为 true，存在则 false`, async () => {
    const s = getStore()
    assert.equal(await s.tryCreate('L1', { lease: 'a', holder: 'x' }), true)
    assert.equal(await s.tryCreate('L1', { lease: 'b', holder: 'y' }), false)
  })
  test(`[${label}] read / list`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'a', resource: 'r1' })
    assert.equal((await s.read('L1')).resource, 'r1')
    assert.deepEqual((await s.list()).map((x) => x.id), ['L1'])
    assert.equal(await s.read('nope'), null)
  })
  test(`[${label}] remove 仅持有者（lease 匹配）可释放`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'a' })
    await s.remove('L1', 'wrong')
    assert.notEqual(await s.read('L1'), null) // 未删
    await s.remove('L1', 'a')
    assert.equal(await s.read('L1'), null)    // 已删
  })
  test(`[${label}] steal 防 ABA：lease 不匹配不删（删的是观测到的那一代）`, async () => {
    const s = getStore()
    await s.tryCreate('L1', { lease: 'gen1' })
    await s.steal('L1', 'gen0')             // 观测到的是旧 lease gen0 → 现存 gen1 不可被它偷
    assert.notEqual(await s.read('L1'), null)
    await s.steal('L1', 'gen1')             // 观测到 gen1 → 删
    assert.equal(await s.read('L1'), null)
  })
  test(`[${label}] steal 幂等：对不存在的 id 无害`, async () => {
    const s = getStore()
    await s.steal('ghost', 'x') // 不抛
  })
}
```

- [ ] **Step 2: Write the FS wirer test**

```js
// tests/contract/fs-lock.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockContract } from './lock-contract.mjs'
import { getLockStore, __resetStores } from '../../common/lib/storage/index.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-lock-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
lockContract(test, 'fs', () => getLockStore())
```

- [ ] **Step 3: Run to verify it fails**

Run: `node --test tests/contract/fs-lock.test.mjs`
Expected: FAIL — factory/adapter not yet present (resolved at Task 8)

- [ ] **Step 4: Write the FS LockStore adapter**

```js
// common/lib/storage/fs/lock.mjs
import { readdirSync, unlinkSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createJsonExclusive, readJson } from '../../store.mjs'
import { locksDir, lockCapDir } from '../../paths.mjs'

const ID_RE = /^[A-Za-z0-9_-]+$/
function lockPath(id) { if (!ID_RE.test(id)) throw new Error(`非法 lockId：${id}`); return join(locksDir(), `${id}.json`) }
let capSeq = 0
// 捕获-rename 删：把 lockPath 原子搬到 stealer 唯一名再删；并发偷者只有一个 rename 成功，余者 ENOENT。
function captureUnlink(id) {
  const cap = join(lockCapDir(), `${id}.${process.pid}.${Date.now()}.${capSeq++}`)
  try { mkdirSync(lockCapDir(), { recursive: true }); renameSync(lockPath(id), cap) }
  catch (e) { if (e.code === 'ENOENT') return; throw e }
  try { unlinkSync(cap) } catch { /* noop */ }
}

export function createFsLockStore() {
  return {
    async tryCreate(id, rec) { return createJsonExclusive(lockPath(id), rec) },
    async read(id) { return readJson(lockPath(id)) },
    async list() {
      let names
      try { names = readdirSync(locksDir()) } catch { return [] }
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const rec = readJson(join(locksDir(), n))
        if (rec) out.push({ id: n.slice(0, -5), ...rec })
      }
      return out
    },
    async remove(id, lease) {
      const rec = readJson(lockPath(id))
      if (!rec) return
      if (lease != null && rec.lease !== lease) return // 非持有者不可释放
      captureUnlink(id)
    },
    async steal(id, lease) {
      const rec = readJson(lockPath(id))
      if (rec && lease != null && rec.lease !== lease) return // 仅删观测到的那一代（防 ABA）
      captureUnlink(id)
    },
  }
}
```

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/fs/lock.mjs tests/contract/lock-contract.mjs tests/contract/fs-lock.test.mjs
git commit -m "feat(storage): FS LockStore 适配器 + 锁契约（lease 守护 steal 防 ABA）"
```

---

## Task 6: LivenessStore FS adapter + contract

**Files:**
- Create: `common/lib/storage/fs/liveness.mjs`
- Create: `tests/contract/liveness-contract.mjs`
- Test: `tests/contract/fs-liveness.test.mjs`

- [ ] **Step 1: Write the reusable contract**

```js
// tests/contract/liveness-contract.mjs
import assert from 'node:assert/strict'

// seed(sid, alias): 由各后端在 beat 前播种 .self（FS = writeSelf；Redis 阶段同义）
export function livenessContract(test, label, getStore, seed) {
  test(`[${label}] beat 后 freshness 接近 0；无记录返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.freshness('s1'), null)
    seed('s1', 'alice')
    await s.beat('s1', { state: 'active' })
    const age = await s.freshness('s1')
    assert.equal(typeof age, 'number')
    assert.equal(age >= 0 && age < 2000, true)
  })
  test(`[${label}] listFresh 枚举已 beat 会话（含 alias + ageMs）`, async () => {
    const s = getStore()
    seed('s1', 'alice'); await s.beat('s1')
    const fresh = await s.listFresh()
    const rec = fresh.find((r) => r.sid === 's1')
    assert.ok(rec, '应枚举到 s1')
    assert.equal(rec.alias, 'alice')
    assert.equal(typeof rec.ageMs, 'number')
  })
  test(`[${label}] beat 在 .self 未播种时为 no-op`, async () => {
    const s = getStore()
    await s.beat('ghost') // 不抛
    assert.equal(await s.freshness('ghost'), null)
  })
}
```

- [ ] **Step 2: Write the FS wirer test**

```js
// tests/contract/fs-liveness.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { livenessContract } from './liveness-contract.mjs'
import { getLivenessStore, __resetStores } from '../../common/lib/storage/index.mjs'
import { writeSelf } from '../../common/lib/identity.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-live-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
livenessContract(test, 'fs', () => getLivenessStore(), (sid, alias) => writeSelf(sid, alias))
```

- [ ] **Step 3: Run to verify it fails**

Run: `node --test tests/contract/fs-liveness.test.mjs`
Expected: FAIL — factory/adapter not yet present (resolved at Task 8). (Confirm `writeSelf` is exported by `identity.mjs`; if not, this task's seed must use the existing helper that writes `.self`.)

- [ ] **Step 4: Write the FS LivenessStore adapter**

```js
// common/lib/storage/fs/liveness.mjs
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson, readJson } from '../../store.mjs'
import { selfFile, neighborsDir } from '../../paths.mjs'
import { withKeyLock } from '../mutex.mjs'

export function createFsLivenessStore() {
  return {
    // 单机单时钟：beat_ts 用本机墙钟（FS 永不跨机；Redis 阶段改服务端 TIME）。
    async beat(sid, fields = {}) {
      return withKeyLock(`self:${sid}`, () => {
        const cur = readJson(selfFile(sid))
        if (!cur) return // .self 未播种
        atomicWriteJson(selfFile(sid), { ...cur, ...fields, beat_ts: new Date().toISOString() })
      })
    },
    async freshness(sid) {
      const bt = readJson(selfFile(sid))?.beat_ts
      if (!bt) return null
      const ms = Date.parse(bt)
      return Number.isNaN(ms) ? null : Date.now() - ms
    },
    async listFresh() {
      let names
      try { names = readdirSync(join(neighborsDir(), '.self')) } catch { return [] }
      const now = Date.now()
      const out = []
      for (const n of names) {
        if (!n.endsWith('.json')) continue
        const self = readJson(selfFile(n.slice(0, -5)))
        if (!self?.alias) continue
        const ms = self.beat_ts ? Date.parse(self.beat_ts) : NaN
        out.push({ sid: n.slice(0, -5), alias: self.alias, beat_ts: self.beat_ts ?? null, ageMs: Number.isNaN(ms) ? null : now - ms })
      }
      return out
    },
  }
}
```

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/fs/liveness.mjs tests/contract/liveness-contract.mjs tests/contract/fs-liveness.test.mjs
git commit -m "feat(storage): FS LivenessStore 适配器 + 存活契约（单时钟 freshness/listFresh）"
```

---

## Task 7: WatchPort FS adapter + contract

**Files:**
- Create: `common/lib/storage/fs/watch.mjs`
- Create: `tests/contract/watch-contract.mjs`
- Test: `tests/contract/fs-watch.test.mjs`

- [ ] **Step 1: Write the reusable contract**

```js
// tests/contract/watch-contract.mjs
import assert from 'node:assert/strict'

// makeTarget(): 返回一个可被 trigger() 触发变更的目标路径；trigger(): 制造一次变更使 predicate 翻真
export function watchContract(test, label, getPort, makeTarget, trigger) {
  test(`[${label}] 谓词预检为真 → preexisting`, async () => {
    const p = getPort()
    const { why } = await p.waitForChange({ targets: [], predicate: () => true, timeoutMs: 1000 })
    assert.equal(why, 'preexisting')
  })
  test(`[${label}] 超时 → timeout`, async () => {
    const p = getPort()
    const { why } = await p.waitForChange({ targets: [], predicate: () => false, timeoutMs: 80 })
    assert.equal(why, 'timeout')
  })
  test(`[${label}] onTick 返回字符串 → 以该原因早退`, async () => {
    const p = getPort()
    let n = 0
    const { why } = await p.waitForChange({ targets: [], predicate: () => false, tickMs: 250, timeoutMs: 5000, onTick: () => (++n >= 1 ? 'session-gone' : null) })
    assert.equal(why, 'session-gone')
  })
  test(`[${label}] 变更后谓词翻真 → change`, async () => {
    const p = getPort()
    const target = makeTarget()
    let ready = false
    const pr = p.waitForChange({ targets: [target], predicate: () => ready, tickMs: 250, timeoutMs: 5000 })
    setTimeout(() => { ready = true; trigger(target) }, 60)
    assert.equal((await pr).why, 'change')
  })
}
```

- [ ] **Step 2: Write the FS wirer test**

```js
// tests/contract/fs-watch.test.mjs
import { test, beforeEach } from 'node:test'
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchContract } from './watch-contract.mjs'
import { getWatchPort, __resetStores } from '../../common/lib/storage/index.mjs'

let base
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'nb-watch-')))
  process.env.NEIGHBORS_PROJECT_DIR = base
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  __resetStores()
})
watchContract(
  test, 'fs', () => getWatchPort(),
  () => { const d = join(base, 'wd'); mkdirSync(d, { recursive: true }); return d },
  (dir) => writeFileSync(join(dir, `f-${Date.now()}.json`), '{}'),
)
```

- [ ] **Step 3: Run to verify it fails**

Run: `node --test tests/contract/fs-watch.test.mjs`
Expected: FAIL — factory/adapter not yet present (resolved at Task 8)

- [ ] **Step 4: Write the FS WatchPort adapter**

```js
// common/lib/storage/fs/watch.mjs
import { watch as fsWatch, mkdirSync } from 'node:fs'

// 承载 runCondition 全语义：预检 + arm 后复查（闭合 TOCTOU）+ tick（复查谓词 + onTick 早退）+ 超时。
export function createFsWatchPort() {
  return {
    waitForChange({ targets = [], predicate = () => false, onTick = () => null, tickMs = 1000, timeoutMs = 0, signal } = {}) {
      return new Promise((resolve) => {
        let done = false
        const watchers = []
        let tickTimer = null
        let toTimer = null
        const onAbort = () => finish('aborted')
        const finish = (why) => {
          if (done) return
          done = true
          for (const w of watchers) { try { w.close() } catch { /* noop */ } }
          if (tickTimer) clearInterval(tickTimer)
          if (toTimer) clearTimeout(toTimer)
          if (signal) signal.removeEventListener?.('abort', onAbort)
          resolve({ why })
        }
        const check = () => { try { if (predicate()) finish('change') } catch { /* 谓词异常忽略，继续等 */ } }
        try { if (predicate()) return finish('preexisting') } catch { /* noop */ }
        if (signal) { if (signal.aborted) return finish('aborted'); signal.addEventListener?.('abort', onAbort) }
        for (const dir of targets) {
          try { mkdirSync(dir, { recursive: true }); watchers.push(fsWatch(dir, check)) } catch { /* 监听不可用 → 靠 tick 兜底 */ }
        }
        check() // arm 后复查
        if (done) return
        tickTimer = setInterval(() => {
          let early = null
          try { early = onTick() } catch { /* noop */ }
          if (early) return finish(early)
          check() // 兜 inotify 边沿合并 / 非单调谓词
        }, Math.max(100, tickMs))
        if (timeoutMs > 0) toTimer = setTimeout(() => finish('timeout'), timeoutMs)
      })
    },
  }
}
```

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/fs/watch.mjs tests/contract/watch-contract.mjs tests/contract/fs-watch.test.mjs
git commit -m "feat(storage): FS WatchPort 适配器 + 等待契约（预检/复查/tick/早退）"
```

---

## Task 8: Backend factory `index.mjs` (turns Tasks 3–7 green)

**Files:**
- Create: `common/lib/storage/index.mjs`
- Test: `tests/storage-factory.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// tests/storage-factory.test.mjs
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { getKvStore, getMessageStore, getLockStore, getLivenessStore, getWatchPort, __resetStores } from '../common/lib/storage/index.mjs'

beforeEach(() => {
  delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
  for (const p of ['MESSAGES', 'LOCKS', 'KV', 'LIVENESS', 'WATCH']) delete process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${p}`]
  __resetStores()
})
test('默认 fs：各端口返回对象，单例稳定', () => {
  const a = getKvStore(); const b = getKvStore()
  assert.equal(a, b)
  assert.equal(typeof getMessageStore().publish, 'function')
  assert.equal(typeof getLockStore().tryCreate, 'function')
  assert.equal(typeof getLivenessStore().beat, 'function')
  assert.equal(typeof getWatchPort().waitForChange, 'function')
})
test('阶段 1 选择 redis 抛错（Redis 在阶段 2）', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  __resetStores()
  assert.throws(() => getMessageStore(), /阶段 1 仅支持 fs/)
})
test('每端口覆盖优先于全局', () => {
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'fs'
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_LOCKS = 'redis'
  __resetStores()
  assert.throws(() => getLockStore(), /阶段 1 仅支持 fs/)
  assert.equal(typeof getKvStore().get, 'function') // 其它端口不受影响
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test tests/storage-factory.test.mjs`
Expected: FAIL — `index.mjs` not found

- [ ] **Step 3: Write the factory**

```js
// common/lib/storage/index.mjs
// 后端工厂：按端口选择（全局默认 fs，可每端口覆盖）。阶段 1 仅 fs；redis 在阶段 2。
import { createFsKvStore } from './fs/kv.mjs'
import { createFsMessageStore } from './fs/message.mjs'
import { createFsLockStore } from './fs/lock.mjs'
import { createFsLivenessStore } from './fs/liveness.mjs'
import { createFsWatchPort } from './fs/watch.mjs'

function backendFor(port) {
  const g = (process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND || 'fs').toLowerCase()
  const per = (process.env[`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND_${port}`] || '').toLowerCase()
  return per || g
}
function pick(port, fsMake) {
  const b = backendFor(port)
  if (b !== 'fs') throw new Error(`阶段 1 仅支持 fs 后端（${port}=${b}）；Redis 在阶段 2`)
  return fsMake()
}
const singletons = new Map()
function singleton(name, make) { if (!singletons.has(name)) singletons.set(name, make()); return singletons.get(name) }

export function getKvStore() { return singleton('kv', () => pick('KV', createFsKvStore)) }
export function getMessageStore() { return singleton('message', () => pick('MESSAGES', createFsMessageStore)) }
export function getLockStore() { return singleton('lock', () => pick('LOCKS', createFsLockStore)) }
export function getLivenessStore() { return singleton('liveness', () => pick('LIVENESS', createFsLivenessStore)) }
export function getWatchPort() { return singleton('watch', () => pick('WATCH', createFsWatchPort)) }
// 测试用：清单例（切换 env/tmpdir 后调用）。
export function __resetStores() { singletons.clear() }
```

- [ ] **Step 4: Run the factory test AND all contract tests (now green)**

Run: `node --test tests/storage-factory.test.mjs tests/contract/`
Expected: PASS — factory tests pass; all five `fs-*.test.mjs` contract suites pass.

- [ ] **Step 5: Commit**

```bash
git add common/lib/storage/index.mjs tests/storage-factory.test.mjs
git commit -m "feat(storage): 后端工厂（按端口选择，阶段 1 仅 fs）— 契约测试转绿"
```

---

## Task 9: Full-suite regression + coverage gate

**Files:** none (verification only)

- [ ] **Step 1: Run the entire suite**

Run: `npm test`
Expected: PASS — all new storage/contract tests pass AND every pre-existing test still passes (no consumer was modified, so existing behavior is unchanged).

- [ ] **Step 2: Confirm the build still bundles**

Run: `npm run build`
Expected: success (no bundle references the new `storage/` modules yet; this confirms nothing broke).

- [ ] **Step 3: If any pre-existing test failed**

Investigate before proceeding — a Plan 1A change should not affect existing tests. Use superpowers:systematic-debugging. Do not modify existing consumers in this plan; if an existing test depends on a path/constant the new code touched, the new code is wrong, not the test.

- [ ] **Step 4: Commit (only if a fix to NEW files was needed)**

```bash
git add -A
git commit -m "fix(storage): 修正适配器以保持既有套件全绿"
```

---

## Self-Review (completed during authoring)

**Spec coverage (Plan 1A scope = ports + FS adapters + contract harness):**
- 5 ports defined (§4.1–4.5) → Tasks 3–7 each implement one; interfaces match the "Port Interfaces" block.
- `seq`-agnostic ordering token (§5.4) → `MessageStore` exposes `_order`/`publish().order`; FS uses `id`. Redis `seq` deferred to Plan 2 (correct — no FS seq counter needed single-machine).
- lease-guarded `steal` ABA (§5.2) → Task 5 contract asserts mismatched-lease no-op.
- RMW→atomic primitives (§5.3) → `patch`/`casNumber`/`incr` in KV (Task 3), `beat` patch in Liveness (Task 6).
- per-key async mutex (§5.1) → Task 2; used by KV/Liveness FS adapters.
- WatchPort full contract (§4.4) → Task 7 (predicate/pre-check/post-arm-recheck/onTick early-exit/tick).
- single-clock `freshness` (§6a, FS branch) → Task 6.
- per-port backend selection (D8) → Task 8 factory.
- list-skips-corrupt-never-throws (§4.1/§4.2) → Task 4 (bad-JSON test) + Task 5 contract.
- **Deferred to Plan 1B (NOT in 1A):** consumer cutover, seq migration of cursors/maxInboxId/gcBroadcast, enumeration inversion, addressability decoupling, alias atomic claim, GC ts/wide-window, hooks async discipline, bundles. **Deferred to Plan 2:** Redis adapters, cross-machine, keyspace WatchPort, server-TIME liveness.

**Placeholder scan:** none — every code step contains full source.

**Type consistency:** `__resetStores`, `getXStore()` names, `{ns,id}` key shape, `{kind,alias,box}` channel shape, `_order` field, `lease` guard, `{why}` return — all consistent across Tasks 3–8 and the Port Interfaces block.

---

## Successor plans (NOT part of 1A)

- **Plan 1B — Consumer cutover:** rewire `cursor/chancursor/contchain/store/deliver/send-core/locks/heartbeat/sessions/identity/gc/watch/channel-server` and the hooks onto the ports; land the intentional behavior changes (seq token migration, liveness enumeration inversion + addressability `!=DEAD`, alias atomic claim + gcDeadSessions reaping, GC ts/wide-window, async mutex around `lockAcquire`/`commit`, hook await-before-emit); update bundles + `bundle-freshness`. Written once 1A's interfaces are merged.
- **Plan 2 — Redis + cross-machine:** Redis adapters (publish-Lua `seq=INCR`, lease compare-and-delete, server-`TIME` liveness-Lua, keyspace WatchPort + poll fallback), cross-machine `repoKey`, hook connection lifecycle, replay the contract harness against Redis, plus the dual-namespace cross-machine integration test.

## Plan 2 entry criteria (from Plan 1A final review — NOT 1A blockers)

These were flagged by the whole-increment review as parity-gate weaknesses to resolve *before* the Redis adapters land, so the shared contracts are a real cross-backend gate:

1. **Make `keys.mjs` `NS` load-bearing.** Today `fs/kv.mjs` `fileFor`/`dirFor` hardcode the namespace literals (`self`/`cursor`/`chan`/`cont`/`status`) in switches rather than referencing `NS` from `keys.mjs`, so the "single vocabulary" can silently diverge. Route KV adapters' namespace validation through `kvKey`/`NS` (or have contracts construct keys via `kvKey`) so a typo is caught.
2. **Pin `casNumber` typing.** The FS impl is value-generic CAS (`!==`) but the name implies numeric; a Redis Lua/`WATCH` impl may enforce numeric `expect`. Add a contract case fixing the coercion/typing behavior (or rename to `cas`) so FS and Redis are forced to agree.
3. **Liveness seed parity:** the Redis liveness wirer must supply a `seed(sid, alias)` equivalent to FS `writeSelf`, and the `age < 2000ms` assertion must hold under server-`TIME`.
