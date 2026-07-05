# FS → Redis 数据迁移脚本 实现计划

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划实现一次性管理脚本 `migrate-fs-to-redis.mjs`,把 FS 后端持久用户数据(广播/信箱/status)幂等迁移到 Redis 后端。
> **现状:已实现、其后被取代——迁移工具已随项目转纯 Redis 架构(FS 后端整体删除)被蓄意删除(提交 `913eea3`)、非常驻。** fs→redis 迁移本身已完成;此脚本作为一次性迁移工具不再保留。**替代**:`plugins/intercom/scripts/export-fs-archive.mjs`(只读导出旧 fs 数据为归档,不进 redis)。详见同名 spec [../specs/2026-06-18-fs-to-redis-migration-design.md](../specs/2026-06-18-fs-to-redis-migration-design.md) 顶部废弃说明。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准,演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制:`neighbors`→`intercom`(`plugins/neighbors/`→`plugins/intercom/`、`NEIGHBORS_*`→`INTERCOM_*`)、FS 后端及其端口适配器、本文 `docs/superpowers/`→`docs/archive/`。本文仅留作历史记录。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 写一个一次性管理脚本,把 neighbors 插件 FS 后端的持久用户数据(广播历史、信箱 new/cur、status)幂等迁移到 Redis 后端。

**Architecture:** 单文件 `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`:导出纯函数 `migrateFsToRedis({source,target,dryRun,log})`(只依赖注入的 Message+KV 端口句柄、零静态 storage import、后端无关)+ `main()`(解析 flag → 设 `CLAUDE_PLUGIN_OPTION_*` env → 动态 import 真适配器 → 连通/quiescent 预检 → 调 core)。core 用内存 fake 端口完整单测,真 Redis 端到端复用 `tests/contract/` 的 skip 门控。

**Tech Stack:** Node ESM(兼容 bun)、`node:test`、既有 storage 端口适配器(`createFs*Store`/`createRedis*Store`)、`lib/storage/keys.mjs` 的 `kvKey`、`lib/sessions.mjs` 的 `aliveStateFromRec`/`localPidLiveness`。

**纪律:** 多会话共享工作树——一律 `git add/commit -- <精确路径>`,绝不 `git add -A`;每阶段落绿即提交。

**完整设计依据:** [docs/archive/specs/2026-06-18-fs-to-redis-migration-design.md](../specs/2026-06-18-fs-to-redis-migration-design.md)

---

## 关键事实(实现时不要再猜,已核源码)

- `redisUrl()`(`lib/storage/redis/conn.mjs:9`)读 `process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`,值含 `://` 即用之、否则默认 `redis://127.0.0.1:6379`。
- namespace=`repoKeyFor()`(`conn.mjs:52`)读 `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`,否则 git `rev-list --max-parents=0` 派生;`repoKey()` 锚 `NEIGHBORS_PROJECT_DIR||cwd`。
- 源 FS 锚:`neighborsDir()`(`lib/paths.mjs:86-87`)优先 `NEIGHBORS_DIR`,否则 `<NEIGHBORS_PROJECT_DIR||CLAUDE_PROJECT_DIR||cwd>/.claude/neighbors`。
- `createFsMessageStore().list(ch)` 返回的每条含顶层 `id` 与 `_order`(`lib/storage/fs/message.mjs:22`);`publish(ch,msg)` 的 `ch` 支持 `{kind:'broadcast'}` / `{kind:'inbox',alias,box:'new'|'cur'}`。
- Redis `PUBLISH_LUA`(`lib/storage/redis/message.mjs:35-43`)只覆盖 `m._order=seq`,其余字段(含 `claimed_ts`)原样保留;故 cur 直接 `publish` 即保 `claimed_ts`,**不用 `claim`**(那会铸新 `claimed_ts`)。
- `createRedisKvStore().createIfAbsent(key,obj)`(`lib/storage/redis/kv.mjs:84-88`)= `SET NX`,已存返 `false` 不覆盖。
- `kvKey(ns,id)`(`lib/storage/keys.mjs`)→ `{ns,id}`;status 用 `kvKey('status', alias)`。
- `aliveStateFromRec(rec,aliveSids,deadLocalSids)`(`lib/sessions.mjs:59-67`)纯函数:`fresh=ageMs!==null && ageMs<heartbeatTtl()*1000`;`localPidLiveness()`(`:46-49`)扫 `CLAUDE_CONFIG_DIR/sessions` 给 `{aliveSids,deadLocalSids}`。
- 测试隔离暗坑(记忆/ARCHITECTURE):涉 aliveState/liveness 的测试须设干净临时 `CLAUDE_CONFIG_DIR` + `NEIGHBORS_PROJECT_DIR`;`tests/_setup.mjs` 默认把后端钉 `fs`,redis 测试在 `beforeEach` 显式设 `redis` + 临时 namespace,`after` 恢复 `fs`。

---

## File Structure

- **Create** `plugins/neighbors/scripts/migrate-fs-to-redis.mjs` — 迁移 core(纯,导出 `migrateBroadcast`/`migrateInbox`/`migrateStatus`/`migrateFsToRedis`)+ CLI(`parseArgs`/`applyEnv`/`liveSessionsFrom`/`main`)。
- **Create** `plugins/neighbors/tests/migrate.test.mjs` — core 与 CLI 纯函数单测(内存 fake 端口,默认 fs 基线,无需 redis)。
- **Create** `plugins/neighbors/tests/contract/redis-migrate.test.mjs` — 真 Redis 端到端(skip 门控)。
- **Modify** `docs/ARCHITECTURE.md` — 补迁移脚本说明。
- **Modify** `docs/redis-backend-config.md` — 补「从 FS 迁移既有数据」一步。

---

## Task 1: core — 广播迁移(按 ULID 升序、`_order` 重铸、跳已存)

**Files:**
- Create: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`
- Test: `plugins/neighbors/tests/migrate.test.mjs`

- [ ] **Step 1: 写失败测试**

`plugins/neighbors/tests/migrate.test.mjs`:

```js
// tests/migrate.test.mjs — core 与 CLI 纯函数单测(内存 fake 端口,默认 fs 基线,无需 redis)
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { migrateBroadcast } from '../scripts/migrate-fs-to-redis.mjs'

// 内存 fake MessageStore：按 channelKey 存数组;publish 盖递增 _order(模拟 Redis INCR seq)。
function fakeMessageStore() {
  const boxes = new Map() // channelKey -> [{...msg,_order}]
  let seq = 0
  const key = (ch) => ch.kind === 'broadcast' ? 'broadcast' : `inbox:${ch.alias}:${ch.box || 'new'}`
  return {
    _boxes: boxes,
    async list(ch) { return (boxes.get(key(ch)) || []).map((m) => ({ ...m })) },
    async listInboxAliases() {
      const set = new Set()
      for (const k of boxes.keys()) { const p = k.split(':'); if (p[0] === 'inbox') set.add(p[1]) }
      return [...set]
    },
    async publish(ch, msg) {
      const k = key(ch); const arr = boxes.get(k) || []
      arr.push({ ...msg, _order: ++seq }); boxes.set(k, arr); return { order: seq }
    },
  }
}

let source, target
beforeEach(() => { source = { message: fakeMessageStore(), kv: null }; target = { message: fakeMessageStore(), kv: null } })

test('广播按 ULID 升序搬、_order 重铸为递增数值、空目标全搬', async () => {
  // 故意乱序放入源
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZC', body: 'b' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'a' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZB', body: 'c' })
  const r = await migrateBroadcast(source, target, false)
  assert.deepEqual(r, { migrated: 3, skipped: 0 })
  const got = await target.message.list({ kind: 'broadcast' })
  assert.deepEqual(got.map((m) => m.id), ['01HZA', '01HZB', '01HZC'], '应按 ULID 升序 publish')
  assert.ok(got.every((m) => typeof m._order === 'number'), '_order 应重铸为数值 seq')
  assert.ok(got[0]._order < got[1]._order && got[1]._order < got[2]._order, '_order 应单调递增')
})

test('广播跳已存 id(按 id 去重)', async () => {
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'a' })
  await source.message.publish({ kind: 'broadcast' }, { id: '01HZB', body: 'b' })
  await target.message.publish({ kind: 'broadcast' }, { id: '01HZA', body: 'old' }) // 目标已有 A
  const r = await migrateBroadcast(source, target, false)
  assert.deepEqual(r, { migrated: 1, skipped: 1 })
  const ids = (await target.message.list({ kind: 'broadcast' })).map((m) => m.id).sort()
  assert.deepEqual(ids, ['01HZA', '01HZB'])
})
```

- [ ] **Step 2: 运行测试验证失败**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: FAIL —— `migrateBroadcast` 未导出 / 模块不存在。

- [ ] **Step 3: 写最小实现**

`plugins/neighbors/scripts/migrate-fs-to-redis.mjs`:

```js
// scripts/migrate-fs-to-redis.mjs
// 一次性管理工具:把 FS 后端持久用户数据迁移到 Redis 后端。
// core 纯、后端无关(只用注入的 source/target 端口句柄,绝不调 getMessageStore() 单例);
// CLI 在 main() 设 env 后才动态 import 真适配器。设计:docs/archive/specs/2026-06-18-fs-to-redis-migration-design.md

// ULID 定长 26 字符,字典序==时间序。
const byUlidIdAsc = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// 广播:目标已有 id 跳过;其余按 ULID 升序 publish(_order 由 Redis 重铸为递增 seq,正确——跨后端 ULID 串无法作数值 score)。
export async function migrateBroadcast(source, target, dryRun) {
  const ch = { kind: 'broadcast' }
  const existing = new Set((await target.message.list(ch)).map((m) => m.id))
  const src = (await source.message.list(ch)).slice().sort(byUlidIdAsc)
  let migrated = 0, skipped = 0
  for (const msg of src) {
    if (existing.has(msg.id)) { skipped++; continue }
    if (!dryRun) await target.message.publish(ch, msg)
    migrated++
  }
  return { migrated, skipped }
}
```

- [ ] **Step 4: 运行测试验证通过**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(2 测试)。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs plugins/neighbors/tests/migrate.test.mjs
git commit -m "feat: migrate-fs-to-redis core — broadcast migration"
```

---

## Task 2: core — 信箱 new/cur(new∩cur 去重 cur 胜、`claimed_ts` 保留)

**Files:**
- Modify: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`
- Test: `plugins/neighbors/tests/migrate.test.mjs`

- [ ] **Step 1: 写失败测试(追加到 migrate.test.mjs)**

```js
import { migrateInbox } from '../scripts/migrate-fs-to-redis.mjs'

test('信箱 new/cur 各归正确箱、cur 保留 claimed_ts、按 ULID 升序', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'new' }, { id: '01N2', body: 'unread' })
  await source.message.publish({ kind: 'inbox', alias: 'amber-fox', box: 'cur' }, { id: '01C1', body: 'read', claimed_ts: '2026-06-01T00:00:00.000Z' })
  const r = await migrateInbox(source, target, false)
  assert.equal(r.aliases, 1)
  assert.deepEqual(r.new, { migrated: 1, skipped: 0 })
  assert.deepEqual(r.cur, { migrated: 1, skipped: 0 })
  const cur = await target.message.list({ kind: 'inbox', alias: 'amber-fox', box: 'cur' })
  assert.equal(cur.length, 1)
  assert.equal(cur[0].claimed_ts, '2026-06-01T00:00:00.000Z', 'cur 的 claimed_ts 必须原样保留')
  const neu = await target.message.list({ kind: 'inbox', alias: 'amber-fox', box: 'new' })
  assert.deepEqual(neu.map((m) => m.id), ['01N2'])
})

test('new∩cur 残留:同 id 既在 new 又在 cur → cur 胜、new 副本不写', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01X', body: 'dup-new' })
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'cur' }, { id: '01X', body: 'dup-cur', claimed_ts: '2026-06-01T00:00:00.000Z' })
  const r = await migrateInbox(source, target, false)
  assert.deepEqual(r.new, { migrated: 0, skipped: 0 }, 'new 里的残留副本不写')
  assert.deepEqual(r.cur, { migrated: 1, skipped: 0 })
  const neu = await target.message.list({ kind: 'inbox', alias: 'a', box: 'new' })
  assert.equal(neu.length, 0, 'new 箱不应有该 id')
  const cur = await target.message.list({ kind: 'inbox', alias: 'a', box: 'cur' })
  assert.equal(cur[0].body, 'dup-cur')
})

test('信箱跳已存 id(按箱分别去重)', async () => {
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'n' })
  await target.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'old' })
  const r = await migrateInbox(source, target, false)
  assert.deepEqual(r.new, { migrated: 0, skipped: 1 })
})
```

- [ ] **Step 2: 运行验证失败**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: FAIL —— `migrateInbox` 未导出。

- [ ] **Step 3: 实现(追加到脚本)**

```js
// 信箱:每别名 new∪cur 按 id 去重(cur 胜=已认领/已读),合并后按 ULID 升序各归箱 publish。
// cur 直接 publish 保 claimed_ts(PUBLISH_LUA 只覆盖 _order);_order 重铸——游标全部重建、gcInboxCur 按 claimed_ts 回收,无害。
export async function migrateInbox(source, target, dryRun) {
  const aliases = await source.message.listInboxAliases()
  let nMig = 0, nSkip = 0, cMig = 0, cSkip = 0
  for (const alias of aliases) {
    const cur = await source.message.list({ kind: 'inbox', alias, box: 'cur' })
    let neu = await source.message.list({ kind: 'inbox', alias, box: 'new' })
    const curIds = new Set(cur.map((m) => m.id))
    neu = neu.filter((m) => !curIds.has(m.id)) // new∩cur 崩溃残留:已认领 → cur 胜,丢 new 副本
    const existCur = new Set((await target.message.list({ kind: 'inbox', alias, box: 'cur' })).map((m) => m.id))
    const existNew = new Set((await target.message.list({ kind: 'inbox', alias, box: 'new' })).map((m) => m.id))
    const merged = [
      ...cur.map((m) => ({ m, box: 'cur' })),
      ...neu.map((m) => ({ m, box: 'new' })),
    ].sort((a, b) => byUlidIdAsc(a.m, b.m))
    for (const { m, box } of merged) {
      const exist = box === 'cur' ? existCur : existNew
      if (exist.has(m.id)) { box === 'cur' ? cSkip++ : nSkip++; continue }
      if (!dryRun) await target.message.publish({ kind: 'inbox', alias, box }, m)
      box === 'cur' ? cMig++ : nMig++
    }
  }
  return { aliases: aliases.length, new: { migrated: nMig, skipped: nSkip }, cur: { migrated: cMig, skipped: cSkip } }
}
```

- [ ] **Step 4: 运行验证通过**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(5 测试)。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs plugins/neighbors/tests/migrate.test.mjs
git commit -m "feat: migrate-fs-to-redis core — inbox new/cur with new∩cur dedupe"
```

---

## Task 3: core — status(`createIfAbsent` 跳已存)+ dry-run + 编排器

**Files:**
- Modify: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`
- Test: `plugins/neighbors/tests/migrate.test.mjs`

- [ ] **Step 1: 写失败测试(追加)**

```js
import { migrateStatus, migrateFsToRedis } from '../scripts/migrate-fs-to-redis.mjs'

// 内存 fake KVStore:按 `${ns}:${id}` 存;createIfAbsent 已存返 false;list(ns) 列该 ns。
function fakeKvStore() {
  const m = new Map()
  const k = (key) => `${key.ns}:${key.id}`
  return {
    _m: m,
    async get(key) { return m.has(k(key)) ? m.get(k(key)) : null },
    async createIfAbsent(key, obj) { if (m.has(k(key))) return false; m.set(k(key), obj); return true },
    async list(ns) { const out = []; for (const [kk, obj] of m) { const [n, ...rest] = kk.split(':'); if (n === ns) out.push({ id: rest.join(':'), obj }) } return out },
  }
}

test('status 含 ts 完整迁移、createIfAbsent 跳已存', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.kv.createIfAbsent({ ns: 'status', id: 'amber-fox' }, { alias: 'amber-fox', text: '干活', ts: '2026-06-01T00:00:00.000Z' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'blue-jay' }, { alias: 'blue-jay', text: '审查', ts: '2026-06-02T00:00:00.000Z' })
  await target.kv.createIfAbsent({ ns: 'status', id: 'blue-jay' }, { alias: 'blue-jay', text: '目标已有', ts: 'x' }) // 冲突
  const r = await migrateStatus(source, target, false)
  assert.deepEqual(r, { migrated: 1, skipped: 1 })
  assert.deepEqual(await target.kv.get({ ns: 'status', id: 'amber-fox' }), { alias: 'amber-fox', text: '干活', ts: '2026-06-01T00:00:00.000Z' })
  assert.equal((await target.kv.get({ ns: 'status', id: 'blue-jay' })).text, '目标已有', '已存不覆盖')
})

test('dry-run 零写、report 计数正确', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.message.publish({ kind: 'broadcast' }, { id: '01A', body: 'x' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 't', ts: 'z' })
  const report = await migrateFsToRedis({ source, target, dryRun: true, log: () => {} })
  assert.equal(report.dryRun, true)
  assert.deepEqual(report.broadcast, { migrated: 1, skipped: 0 })
  assert.deepEqual(report.status, { migrated: 1, skipped: 0 })
  assert.equal((await target.message.list({ kind: 'broadcast' })).length, 0, 'dry-run 不写消息')
  assert.equal((await target.kv.list('status')).length, 0, 'dry-run 不写 status')
})

test('dry-run 预测目标已有 status → 计 skipped(不误报 migrated)', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 'src', ts: 'z' })
  await target.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 'tgt', ts: 'y' }) // 目标已有
  const r = await migrateStatus(source, target, true)
  assert.deepEqual(r, { migrated: 0, skipped: 1 }, 'dry-run 应预测已存为 skip')
  assert.equal((await target.kv.get({ ns: 'status', id: 'a' })).text, 'tgt', 'dry-run 不改目标')
})

test('重跑全 skip(幂等)', async () => {
  source.kv = fakeKvStore(); target.kv = fakeKvStore()
  await source.message.publish({ kind: 'broadcast' }, { id: '01A', body: 'x' })
  await source.message.publish({ kind: 'inbox', alias: 'a', box: 'new' }, { id: '01N', body: 'n' })
  await source.kv.createIfAbsent({ ns: 'status', id: 'a' }, { alias: 'a', text: 't', ts: 'z' })
  await migrateFsToRedis({ source, target, dryRun: false, log: () => {} })
  const second = await migrateFsToRedis({ source, target, dryRun: false, log: () => {} })
  assert.deepEqual(second.broadcast, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.inbox.new, { migrated: 0, skipped: 1 })
  assert.deepEqual(second.status, { migrated: 0, skipped: 1 })
})
```

- [ ] **Step 2: 运行验证失败**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: FAIL —— `migrateStatus`/`migrateFsToRedis` 未导出。

- [ ] **Step 3: 实现(追加;注意顶部加 kvKey import)**

在脚本**顶部**(`byUlidIdAsc` 之上)加:

```js
import { kvKey } from '../lib/storage/keys.mjs'
```

在脚本末尾加:

```js
// status:createIfAbsent 天然幂等(已存返 false 跳过);ts 随整对象写入不丢。语义=已有同别名则保留目标值。
export async function migrateStatus(source, target, dryRun) {
  let migrated = 0, skipped = 0
  for (const { id: alias, obj } of await source.kv.list('status')) {
    let wrote
    if (dryRun) wrote = !(await target.kv.get(kvKey('status', alias)))      // 注意 await
    else wrote = await target.kv.createIfAbsent(kvKey('status', alias), obj) // 注意 await
    wrote ? migrated++ : skipped++
  }
  return { migrated, skipped }
}

// 编排:广播 → 信箱 → status,逐段 log,返回结构化 report。
export async function migrateFsToRedis({ source, target, dryRun = false, log = () => {} }) {
  const broadcast = await migrateBroadcast(source, target, dryRun)
  log(`广播: +${broadcast.migrated} ~${broadcast.skipped}`)
  const inbox = await migrateInbox(source, target, dryRun)
  log(`信箱(${inbox.aliases} 别名): new +${inbox.new.migrated} ~${inbox.new.skipped} / cur +${inbox.cur.migrated} ~${inbox.cur.skipped}`)
  const status = await migrateStatus(source, target, dryRun)
  log(`status: +${status.migrated} ~${status.skipped}`)
  return { broadcast, inbox, status, dryRun }
}
```

- [ ] **Step 4: 运行验证通过**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(9 测试)。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs plugins/neighbors/tests/migrate.test.mjs
git commit -m "feat: migrate-fs-to-redis core — status + orchestrator + dry-run"
```

---

## Task 4: CLI — `parseArgs` / `applyEnv`(flag→env 映射,加载顺序)

**Files:**
- Modify: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`
- Test: `plugins/neighbors/tests/migrate.test.mjs`

- [ ] **Step 1: 写失败测试(追加)**

```js
import { parseArgs, applyEnv } from '../scripts/migrate-fs-to-redis.mjs'

test('parseArgs 解析 flag(空格与 = 两式)', () => {
  assert.deepEqual(parseArgs(['--to', 'redis://h:6379', '--namespace', 'ns', '--from', '/d', '--dry-run', '--force']),
    { to: 'redis://h:6379', namespace: 'ns', from: '/d', dryRun: true, force: true })
  assert.deepEqual(parseArgs(['--to=rediss://h', '--dry-run']),
    { to: 'rediss://h', dryRun: true, force: false })
})

test('applyEnv 把 flag 落到正确的 CLAUDE_PLUGIN_OPTION_* env;缺 --to 抛错', () => {
  const saved = { ...process.env }
  try {
    delete process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND
    delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
    delete process.env.NEIGHBORS_DIR
    applyEnv({ to: 'redis://h:6379', namespace: 'ns', from: '/src' })
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND, 'redis://h:6379')
    assert.equal(process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE, 'ns')
    assert.equal(process.env.NEIGHBORS_DIR, '/src')
    assert.throws(() => applyEnv({ namespace: 'x' }), /--to/)
  } finally {
    for (const k of ['CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND', 'CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE', 'NEIGHBORS_DIR']) {
      if (k in saved) process.env[k] = saved[k]; else delete process.env[k]
    }
  }
})
```

- [ ] **Step 2: 运行验证失败**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: FAIL —— `parseArgs`/`applyEnv` 未导出。

- [ ] **Step 3: 实现(追加到脚本末尾)**

```js
// ── CLI ───────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const o = { dryRun: false, force: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--force') o.force = true
    else if (a === '--to') o.to = argv[++i]
    else if (a === '--namespace') o.namespace = argv[++i]
    else if (a === '--from') o.from = argv[++i]
    else if (a.startsWith('--to=')) o.to = a.slice(5)
    else if (a.startsWith('--namespace=')) o.namespace = a.slice(12)
    else if (a.startsWith('--from=')) o.from = a.slice(7)
  }
  return o
}

// 设 env 必须在动态 import 任何 storage 模块之前(conn 惰性读 env、缓存 client/repoKey)。
export function applyEnv(o) {
  if (!o.to) throw new Error('--to <redis-url> 必填(目标 Redis,吃 redis:// / rediss:// scheme)')
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = o.to
  if (o.namespace) process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = o.namespace
  if (o.from) process.env.NEIGHBORS_DIR = o.from
}
```

- [ ] **Step 4: 运行验证通过**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(11 测试)。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs plugins/neighbors/tests/migrate.test.mjs
git commit -m "feat: migrate-fs-to-redis CLI — parseArgs/applyEnv"
```

---

## Task 5: CLI — `liveSessionsFrom` quiescent 判活(用 `aliveStateFromRec`,绕单例)

**Files:**
- Modify: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`
- Test: `plugins/neighbors/tests/migrate.test.mjs`

- [ ] **Step 1: 写失败测试(追加)**

```js
import { liveSessionsFrom } from '../scripts/migrate-fs-to-redis.mjs'

test('liveSessionsFrom:fresh 记录算活、陈旧+无 PID 算 DEAD 被滤', () => {
  // listFresh 形态记录:{sid,alias,ts,beat_ts,ageMs}
  const fresh = { sid: 's1', alias: 'amber-fox', ageMs: 1000 }     // <HEARTBEAT_TTL(30s) → ENGAGED
  const staleNoPid = { sid: 's2', alias: 'blue-jay', ageMs: 9_999_999 } // 超宽窗、无 PID → DEAD
  const live = liveSessionsFrom([fresh, staleNoPid], new Set(['s1']), new Set())
  assert.deepEqual(live.map((r) => r.alias), ['amber-fox'])
})

test('liveSessionsFrom:本机 PID 存活但 beat 陈旧 → AMBIGUOUS 仍算活(idle 会话)', () => {
  const idleAlive = { sid: 's3', alias: 'idle-one', ageMs: 9_999_999 }
  const live = liveSessionsFrom([idleAlive], new Set(['s3']), new Set()) // s3 在 aliveSids → AMBIGUOUS != DEAD
  assert.deepEqual(live.map((r) => r.alias), ['idle-one'])
})

test('liveSessionsFrom:本机 PID 已死 → DEAD 被滤', () => {
  const crashed = { sid: 's4', alias: 'gone', ageMs: 1000 }
  const live = liveSessionsFrom([crashed], new Set(), new Set(['s4'])) // deadLocalSids 优先 → DEAD
  assert.deepEqual(live, [])
})
```

- [ ] **Step 2: 运行验证失败**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: FAIL —— `liveSessionsFrom` 未导出。

- [ ] **Step 3: 实现(在脚本顶部 import 区加,并在 CLI 段加函数)**

顶部 import 区(`kvKey` import 旁)加:

```js
import { aliveStateFromRec } from '../lib/sessions.mjs'
```

CLI 段加:

```js
// quiescent 判活:对源 listFresh 记录套 aliveStateFromRec(新鲜度 + 本机 PID),留 != DEAD 者。
// 绕开 getLivenessStore()/onlineAliases() 单例——main() 此时 env 已指向 Redis 目标,单例会误查目标库。
export function liveSessionsFrom(recs, aliveSids, deadLocalSids) {
  return recs.filter((r) => aliveStateFromRec(r, aliveSids, deadLocalSids) !== 'DEAD')
}
```

- [ ] **Step 4: 运行验证通过**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(14 测试)。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs plugins/neighbors/tests/migrate.test.mjs
git commit -m "feat: migrate-fs-to-redis CLI — quiescent liveSessionsFrom"
```

---

## Task 6: CLI — `main()` 装配(预检 + 动态 import + 跑 core + 打印 report)

**Files:**
- Modify: `plugins/neighbors/scripts/migrate-fs-to-redis.mjs`

> `main()` 牵涉真适配器与进程退出,不在此处单测(覆盖留给 Task 7 的真 Redis 端到端 + Task 4/5 已覆盖的纯函数)。本任务只装配并冒烟 `--help`/缺参行为。

- [ ] **Step 1: 实现 `main()`(追加到脚本末尾)**

```js
import { pathToFileURL } from 'node:url'

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  applyEnv(opts) // ← 必须在下面动态 import 之前

  // env 设好后才动态 import 真适配器(避免任何过早的 env 固化)
  const { createFsMessageStore } = await import('../lib/storage/fs/message.mjs')
  const { createFsKvStore } = await import('../lib/storage/fs/kv.mjs')
  const { createFsLivenessStore } = await import('../lib/storage/fs/liveness.mjs')
  const { createRedisMessageStore } = await import('../lib/storage/redis/message.mjs')
  const { createRedisKvStore } = await import('../lib/storage/redis/kv.mjs')
  const { getRedisClient, redisUrl, __closeRedis } = await import('../lib/storage/redis/conn.mjs')
  const { localPidLiveness } = await import('../lib/sessions.mjs')

  // 预检 1:Redis 连通
  try { await getRedisClient() }
  catch (e) { console.error(`✗ Redis 不可达(${redisUrl()}):${e?.message || e}`); process.exit(1) }

  // 预检 2:源 quiescent(对源 fs liveness 句柄判活,绕单例)
  const recs = await createFsLivenessStore().listFresh()
  const { aliveSids, deadLocalSids } = localPidLiveness()
  const live = liveSessionsFrom(recs, aliveSids, deadLocalSids)
  if (live.length && !opts.force) {
    console.error(`✗ 源有 ${live.length} 个活会话(${live.map((r) => r.alias).join(', ')})。先停所有会话再迁,或 --force 越过。`)
    await __closeRedis(); process.exit(1)
  }
  if (live.length) console.error(`⚠️ --force:忽略 ${live.length} 个活会话;并发迁移可能致广播投递乱序/别名冲突。`)

  const source = { message: createFsMessageStore(), kv: createFsKvStore() }
  const target = { message: createRedisMessageStore(), kv: createRedisKvStore() }
  console.error(opts.dryRun ? '【dry-run】只报不写' : '开始迁移…')
  const report = await migrateFsToRedis({ source, target, dryRun: opts.dryRun, log: (m) => console.error('  ' + m) })
  console.log(JSON.stringify(report, null, 2))
  await __closeRedis()
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: 冒烟测试缺参报错**

Run: `cd plugins/neighbors && bun scripts/migrate-fs-to-redis.mjs`
Expected: 非零退出 + stderr 含 `--to <redis-url> 必填`。

- [ ] **Step 3: 确认纯函数测试仍全绿**

Run: `cd plugins/neighbors && bun test tests/migrate.test.mjs`
Expected: PASS(14 测试,无回归)。

- [ ] **Step 4: 提交**

```bash
git add -- plugins/neighbors/scripts/migrate-fs-to-redis.mjs
git commit -m "feat: migrate-fs-to-redis CLI — main() preflight + assembly"
```

---

## Task 7: 真 Redis 端到端测试(skip 门控)

**Files:**
- Create: `plugins/neighbors/tests/contract/redis-migrate.test.mjs`

- [ ] **Step 1: 写测试**

`plugins/neighbors/tests/contract/redis-migrate.test.mjs`:

```js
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
```

- [ ] **Step 2: 运行(有 redis 则跑、无则 skip)**

Run: `cd plugins/neighbors && bun test tests/contract/redis-migrate.test.mjs`
Expected: PASS(redis 在则真断言;不在则 skip 且不报错)。若本机有 redis,确认 claimed_ts/保序/幂等断言全绿。

- [ ] **Step 3: 全量回归**

Run: `cd plugins/neighbors && bun test`
Expected: 全绿(新增测试不破坏既有 567+ 套件)。

- [ ] **Step 4: 提交**

```bash
git add -- plugins/neighbors/tests/contract/redis-migrate.test.mjs
git commit -m "test: migrate-fs-to-redis end-to-end redis contract (skip-gated)"
```

---

## Task 8: 回写活文档

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/redis-backend-config.md`

- [ ] **Step 1: ARCHITECTURE 补迁移脚本说明**

读 `docs/ARCHITECTURE.md` §5(存储抽象层)末尾,追加一段:

```markdown
### 5.4 FS → Redis 数据迁移(一次性管理工具)

`plugins/neighbors/scripts/migrate-fs-to-redis.mjs` 把 FS 后端的**持久用户数据**(广播历史、信箱 new/cur 保 `claimed_ts`、status 含 `ts`)幂等迁移到 Redis。**只搬持久数据**;cursor/chan/cont/self/liveness/locks/locksub/waits/watch 等瞬态状态不搬(SessionStart 自重建),alias 认领亦不搬(强制 quiescent 下全部可回收)。core 后端无关(只用注入端口句柄),消息 `_order` 跨后端必然重铸为 Redis seq(按 ULID 升序 publish 保相对序;cursor 全部重建,故无害)。用法:`node scripts/migrate-fs-to-redis.mjs --to redis://host:port [--dry-run] [--namespace ns] [--from <fs-dir>] [--force]`。两道预检:Redis 连通 + 源无活会话(`--force` 越过)。
```

- [ ] **Step 2: redis-backend-config 补迁移步骤**

读 `docs/redis-backend-config.md`,在「切换到 Redis 后端」相关流程后追加一节:

```markdown
## 从 FS 迁移既有数据

若此前用 FS 后端积累了消息/状态,切到 Redis 前先迁移(**停掉所有会话**后):

```bash
# 先 dry-run 预览
node plugins/neighbors/scripts/migrate-fs-to-redis.mjs --to redis://127.0.0.1:6379 --dry-run
# 确认无误后实迁
node plugins/neighbors/scripts/migrate-fs-to-redis.mjs --to redis://127.0.0.1:6379
```

搬广播历史、信箱(未读/已读)、status;幂等(可重跑)。瞬态会话状态与别名认领不搬,会话重启时自动重建。有活会话时拒绝,确需越过用 `--force`(可能致投递乱序)。
```

> 若 `docs/redis-backend-config.md` 不存在或结构不同,把上述内容作为新节插入最贴切位置;保持与现有标题层级一致。

- [ ] **Step 3: 提交**

```bash
git add -- docs/ARCHITECTURE.md docs/redis-backend-config.md
git commit -m "docs: document fs→redis migration script in ARCHITECTURE and redis config"
```

---

## 完成判据

- `bun test tests/migrate.test.mjs` 14 测试全绿(core + CLI 纯函数)。
- `npx bun test tests/contract/redis-migrate.test.mjs`:有 redis 真断言全绿、无 redis 干净 skip。
- `npx bun test` 全量无回归。
- `node scripts/migrate-fs-to-redis.mjs --to redis://… --dry-run` 在真部署上跑出合理 report。
- ARCHITECTURE 与 redis-backend-config 已反映迁移脚本(常驻文档可见,非只在 commit/spec)。
