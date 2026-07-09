# Channel 自检探针（channel self-probe）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让运行中的会话经一条自投的 `<channel>` 事件静默自知"channel 实时接收就绪"——收到即自证、没收到不推任何结论。

**Architecture:** SessionStart 钩子在 Redis 写一个 per-sid 耐久标记（`selfprobe:<sid>`）；常驻 MCP server 在 `armChannelPump` 时 **arm-read 立即探一次 + 随现有 2s 轮询重探**（覆盖 `/clear` 同进程重探），仅当标记 ts 比上次处理的更大时才朝自己的 client 发一条纯正向诊断通知（进程内去重）。该通知不经 `send`/pump/游标/self-skip、不落任何 store，与投递正确性核心零交互。

**Tech Stack:** Node/bun ESM，Redis 单后端（`@redis/client`/`Bun.RedisClient` shim），`node:test`/`bun test`，MCP SDK `server.server.notification`。

## Global Constraints

- **不改投递正确性路径**：绝不动 `pump()`/`advanceWatermark`/`claim`/self-skip/游标；探针是独立诊断通知。
- **纯正向、窄口径**：探针内容只确认"实时接收就绪"，无任何负向/"否则如何"措辞；不做 SessionStart 上下文注入（`additionalContext` 不承载探针规则）。
- **不落 store**：探针是纯 server→client 通知，绝不 `post`、绝不污染 `query`/`list` 未读。
- **best-effort 兜底**：探针写/读/推失败一律吞（钩子 try/catch → 不阻塞会话；server 侧 catch → 不崩泵）。遵四钩子 exit-0 契约与 §8 pushOne 语义。
- **db/prefix 单一真源**：标记键经 `redisPrefix()`（namespace-aware）；`bun test`（在 `plugins/intercom/` 下）跑测试，Redis 测试用独立 `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE` + `__flushRedisNamespace`。
- **文案单一来源**：探针内容进 `lib/messages.mjs`（双语 `{zh,en}` + `L()`），不硬编码在 server。
- **测行为不 byte-pin**：断言结构/行为（method、标记 token 存在、发一次、去重），不对整段文案做字节不变断言（遵 `intercom-test-discipline`）。

**关键源码事实（实现依据）**：
- `armChannelPump(server, sid)`（`mcp/channel-server.impl.mjs:136`）一个 server 寿命只跑一次（`runStdio` `connect` 后一次，`intercom-server.impl.mjs:604`）；内含 `setInterval(pump, 2000)`（:159）与首拍 `pump`（:160）——探针轮询搭这条 2s interval。
- `pushOne`（`channel-server.impl.mjs:27`）= `server.server.notification({ method:'notifications/claude/channel', params:{content, meta} })`，写 stdout 即 resolve、CC 未启用 channel 时静默丢弃、仅真断连才 reject。
- `getRedisClient()`（`lib/storage/redis/conn.mjs:47`）懒连单例；`redisPrefix()`（:141）namespace-aware 键前缀；`c.set(key, val, { EX })` / `c.get` / `c.ttl` 为 node-redis v4 API（bun shim 等价）。
- `sessionId()`（`intercom-server.impl.mjs:29`）= `process.env.CLAUDE_CODE_SESSION_ID || null`。
- 文案 accessor 范式：`export const x = () => L({ zh:'…', en:null })`（`lib/messages.mjs:25` 的 `L`）。
- 测试范式：`mcp-beat.test.mjs` 的假 server `{ server:{ request/notification } }` + redis 探针门控 + `__flushRedisNamespace`/`__resetStores`/独立 NS。

**对 spec 的一处 plan 级决定（sync-plan-with-impl）**：spec §5.3 列了"扩展 keyspace 订阅 + 独立回调路由"作低延迟优化。本 plan **对探针取 poll-only（arm-read + 2s 轮询），不为探针改 `subscribeKeyspace`**——spec 明示 keyspace 仅是延迟优化、正确性由轮询保证；poll-only 使 `subscribeKeyspace` 的既有单回调契约零改动，并顺带消解复审的 M2/M3（无订阅改造、无 TOCTOU，2s 内 `/clear` 重探对自诊断足够）。实现落地后回写 spec §5.3 注明此决定。

---

## File Structure

- **Create `lib/selfprobe.mjs`** — 探针 Redis 标记的读写单元（单一职责）：`selfProbeKey(sid)` / `requestSelfProbe(sid, ts?)`（钩子侧写）/ `readSelfProbe(sid)`（server 侧读）+ TTL 常量。仅依赖 `conn.mjs`。
- **Modify `lib/messages.mjs`** — 新增 `selfProbeReady()` 双语文案 accessor（纯正向 + `⟦intercom:channel-ready⟧` 标记）。
- **Modify `mcp/channel-server.impl.mjs`** — 新增 `pushSelfProbe(server)`（发诊断通知）+ `makeSelfProbeChecker(server, sid)`（带进程内去重的 `check()` 闭包）；在 `armChannelPump` 里 arm-read 一次 + 搭 2s interval 轮询。
- **Modify `scripts/on-session-start.mjs`** — `ensureSessionRegistered` 后 best-effort `requestSelfProbe(sid)`。
- **Create `tests/selfprobe.test.mjs`** — 标记读写 + TTL + 覆写（redis-gated）。
- **Create `tests/channel-selfprobe.test.mjs`** — `pushSelfProbe` 发一次 + `makeSelfProbeChecker` 去重/重探/无标记不发/不落 store（redis-gated，假 server spy）。
- **Modify `docs/ARCHITECTURE.md` / `CHANGELOG.md` / `README.md`** — 活文档同步。
- **Modify `docs/specs/2026-07-09-channel-self-probe-design.md`** — 回写 poll-only 决定与 B1 实测结论。

---

### Task 1: 探针标记读写单元 `lib/selfprobe.mjs`

**Files:**
- Create: `plugins/intercom/lib/selfprobe.mjs`
- Test: `plugins/intercom/tests/selfprobe.test.mjs`

**Interfaces:**
- Consumes: `getRedisClient`, `redisPrefix` from `lib/storage/redis/conn.mjs`.
- Produces: `selfProbeKey(sid): string`、`async requestSelfProbe(sid, ts = Date.now()): Promise<void>`、`async readSelfProbe(sid): Promise<number|null>`。

- [ ] **Step 1: 写失败测试**

创建 `plugins/intercom/tests/selfprobe.test.mjs`：

```js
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/intercom && bun test tests/selfprobe.test.mjs`
Expected: FAIL（`Cannot find module '../lib/selfprobe.mjs'` 或导出未定义）。

- [ ] **Step 3: 写最小实现**

创建 `plugins/intercom/lib/selfprobe.mjs`：

```js
// lib/selfprobe.mjs —— channel 自检探针的 Redis 标记读写（单一职责）。
// 钩子侧 requestSelfProbe(sid) 写标记（SET ts, EX ttl）；server 侧 readSelfProbe(sid) 读回 ts|null。
// 标记键 namespace-aware（redisPrefix），是探针的跨进程触发通道——不经消息流/游标/self-skip，
// 与投递正确性路径零交互（见 docs/specs/2026-07-09-channel-self-probe-design.md §5）。
// 每会话 per-sid 单写者（一会话一机器），ts 用钩子本地 Date.now() 即可——server 只在 ts 值之间比较、
// 不与自身时钟比，故无跨机/跨钟问题。
import { getRedisClient, redisPrefix } from './storage/redis/conn.mjs'

// 标记 TTL（秒）：只需活到 server arm-read/轮询读到即可；1h 宽裕且自过期，无需挂 death-GC。
const SELF_PROBE_TTL_S = 3600

// 标记键（namespace-aware）。
export function selfProbeKey(sid) {
  return `${redisPrefix()}selfprobe:${sid}`
}

// 钩子侧：请求一次自检（写 ts + TTL）。每次 SessionStart 覆写为更大 ts → 触发 server 重探。
// ts 可显式传入（测试用确定值）；默认取本地 Date.now()。best-effort：调用方在 try/catch 内调。
export async function requestSelfProbe(sid, ts = Date.now()) {
  if (!sid) return
  const c = await getRedisClient()
  await c.set(selfProbeKey(sid), String(ts), { EX: SELF_PROBE_TTL_S })
}

// server 侧：读当前标记 ts（number）；无标记/非法 → null。
export async function readSelfProbe(sid) {
  if (!sid) return null
  const c = await getRedisClient()
  const v = await c.get(selfProbeKey(sid))
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/intercom && bun test tests/selfprobe.test.mjs`
Expected: PASS（5 pass；无 redis 时 5 skip）。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/lib/selfprobe.mjs plugins/intercom/tests/selfprobe.test.mjs
git commit -m "feat(intercom): self-probe marker read/write (lib/selfprobe.mjs)"
```

---

### Task 2: 探针文案 `lib/messages.mjs`

**Files:**
- Modify: `plugins/intercom/lib/messages.mjs`（新增一个 accessor，追加在 `channelInstructions`（约 :82）附近）
- Test: `plugins/intercom/tests/channel-selfprobe.test.mjs`（本 task 只加一条文案结构测试；Task 3/4 复用同文件）

**Interfaces:**
- Consumes: `L` from `lib/messages.mjs`（同文件内）。
- Produces: `selfProbeReady(): string`——含子串 `⟦intercom:channel-ready⟧`，纯正向、无负向措辞。

- [ ] **Step 1: 写失败测试**

创建 `plugins/intercom/tests/channel-selfprobe.test.mjs`（先只放文案结构测试；不 byte-pin）：

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selfProbeReady } from '../lib/messages.mjs'

test('selfProbeReady 含唯一自检标记且为纯正向（结构，非字节锁定）', () => {
  const s = selfProbeReady()
  assert.match(s, /⟦intercom:channel-ready⟧/, '须含唯一标记供模型辨认')
  assert.match(s, /就绪|ready/i, '须表达"就绪"正向语义')
  // 窄口径：不得出现暗示"无此条则收发失败"的负向措辞
  assert.doesNotMatch(s, /无法收发|收不到.*同伴|发不出/, '不得含负向推断措辞')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: FAIL（`selfProbeReady` 未导出）。

- [ ] **Step 3: 写最小实现**

在 `plugins/intercom/lib/messages.mjs` 的 `channelInstructions`（约 :82）之后追加：

```js
// channel 自检探针内容（纯正向、窄口径）：模型收到即自证"channel 实时接收就绪"；没收到不推任何结论
// （见 docs/specs/2026-07-09-channel-self-probe-design.md §3）。唯一标记 ⟦intercom:channel-ready⟧ 便于辨认非同伴消息。
export const selfProbeReady = () => L({
  zh: '⟦intercom:channel-ready⟧ channel 实时接收就绪：本会话已启用 intercom 实时推送，同伴的唤醒消息可在你空闲时实时送达。这是一次性正向自检，供你静默自知能力、无需向用户汇报。',
  en: null,
})
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: PASS（1 pass）。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/lib/messages.mjs plugins/intercom/tests/channel-selfprobe.test.mjs
git commit -m "feat(intercom): self-probe channel-ready message (positive-only)"
```

---

### Task 3: 探针发射器 `pushSelfProbe`

**Files:**
- Modify: `plugins/intercom/mcp/channel-server.impl.mjs`（新增 import + `pushSelfProbe`，置于 `pushOne`（:27-32）之后）
- Test: `plugins/intercom/tests/channel-selfprobe.test.mjs`（追加）

**Interfaces:**
- Consumes: `selfProbeReady` from `lib/messages.mjs`。
- Produces: `async pushSelfProbe(server): Promise<void>`——调 `server.server.notification({ method:'notifications/claude/channel', params:{ content: selfProbeReady(), meta:{ from:'intercom', id:'channel-ready' } } })`，不落任何 store。

- [ ] **Step 1: 写失败测试**（追加到 `tests/channel-selfprobe.test.mjs`）

在文件末尾追加（含 import 补充到顶部）：

```js
import { pushSelfProbe } from '../mcp/channel-server.impl.mjs'

test('pushSelfProbe 发一条 claude/channel 通知，content 含自检标记', async () => {
  const sent = []
  const server = { server: { notification: (n) => { sent.push(n); return Promise.resolve() } } }
  await pushSelfProbe(server)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /⟦intercom:channel-ready⟧/)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: FAIL（`pushSelfProbe` 未导出）。

- [ ] **Step 3: 写最小实现**

在 `plugins/intercom/mcp/channel-server.impl.mjs` 顶部 import 区加：

```js
import { selfProbeReady } from '../lib/messages.mjs'
import { readSelfProbe } from '../lib/selfprobe.mjs'
```

在 `pushOne`（:32 结束）之后加：

```js
// channel 自检探针发射（spec §5.2）：朝自己的 client 发一条纯正向"实时接收就绪"通知。
// 纯 server→client 通知——不经消息流/游标/claim、不落任何 store（不污染 query/list 未读）。
// best-effort：reject（≈断连）由调用方吞。CC 未启用 channel 时通知照写、静默丢弃（只有模型看得到落地）。
export async function pushSelfProbe(server) {
  await server.server.notification({
    method: 'notifications/claude/channel',
    params: { content: selfProbeReady(), meta: { from: 'intercom', id: 'channel-ready' } },
  })
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: PASS（2 pass）。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/mcp/channel-server.impl.mjs plugins/intercom/tests/channel-selfprobe.test.mjs
git commit -m "feat(intercom): pushSelfProbe emitter (pure diagnostic notification)"
```

---

### Task 4: 去重探测器 `makeSelfProbeChecker` + 接入 `armChannelPump`

**Files:**
- Modify: `plugins/intercom/mcp/channel-server.impl.mjs`（新增 `makeSelfProbeChecker`，改 `armChannelPump`）
- Test: `plugins/intercom/tests/channel-selfprobe.test.mjs`（追加）

**Interfaces:**
- Consumes: `readSelfProbe`（Task 1）、`pushSelfProbe`（Task 3）、`requestSelfProbe`/`selfProbeKey`（Task 1，测试用）。
- Produces: `makeSelfProbeChecker(server, sid): () => Promise<void>`——返回带进程内 `lastProbeTs` 去重的 `check()`：读标记，仅当 `ts > lastProbeTs` 时 `pushSelfProbe` 并推进 `lastProbeTs`。`armChannelPump` 在 arm 时调一次 + 搭 2s interval 每拍调。

- [ ] **Step 1: 写失败测试**（追加到 `tests/channel-selfprobe.test.mjs`）

顶部 import 补 `makeSelfProbeChecker`、`requestSelfProbe`、redis 门控与隔离（与 Task 1 同范式）。追加：

```js
import { makeSelfProbeChecker } from '../mcp/channel-server.impl.mjs'
import { requestSelfProbe } from '../lib/selfprobe.mjs'
import { scanPending } from '../lib/deliver.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, after } from 'node:test'

const NS = 'test-channel-selfprobe'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const rt = (name, fn) => test(name, { skip: redisUp ? false : 'Redis 不可达，跳过' }, fn)
const SID = 'S-chan-probe-1'
const spyServer = () => { const sent = []; return { sent, server: { notification: (n) => { sent.push(n); return Promise.resolve() } } } }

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

rt('无标记 → check() 不发', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await check(); assert.equal(s.sent.length, 0)
})

rt('有标记 → check() 发一次；再 check() 同标记去重（仍 1）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000)
  await check(); assert.equal(s.sent.length, 1)
  await check(); assert.equal(s.sent.length, 1, '同标记不重发')
})

rt('更大 ts 标记（模拟 /clear 重探）→ check() 再发一次（共 2）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000); await check()
  await requestSelfProbe(SID, 2000); await check()
  assert.equal(s.sent.length, 2)
})

rt('探针不落 store（scanPending 无新增未读）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000); await check()
  const { items } = await scanPending(SID)
  assert.equal(items.length, 0, '探针是纯通知、绝不建消息/未读')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: FAIL（`makeSelfProbeChecker` 未导出）。

- [ ] **Step 3: 写最小实现**

在 `plugins/intercom/mcp/channel-server.impl.mjs` 的 `pushSelfProbe` 之后加：

```js
// 去重探测器（spec §5.3）：返回带进程内 lastProbeTs 的 check()。arm-read 与 2s 轮询都调它——
// 仅当标记 ts 比上次处理的更大才发（防 arm-read 与轮询双发）。抽出便于测（注入 fake server + 直接驱动标记）。
// 跨进程无需 CAS：一会话一 server 进程（记忆 subagent-shares-session-mcp-server），去重是纯进程内比较。
export function makeSelfProbeChecker(server, sid) {
  let lastProbeTs = 0
  return async function check() {
    const ts = await readSelfProbe(sid)
    if (ts != null && ts > lastProbeTs) {
      lastProbeTs = ts
      try { await pushSelfProbe(server) } catch { /* best-effort≈断连；不崩泵 */ }
    }
  }
}
```

在 `armChannelPump`（:136）体内，`setInterval(... pump ...)`（:159）**替换**为搭载探针轮询、并在首拍 `pump` 后加 arm-read：

```js
  // 原：setInterval(() => { pump(server, sid).catch(() => {}) }, 2000).unref?.()
  // 改：2s 轮询同时驱动 pump 与探针 check（探针 poll-only：keyspace 非必需，轮询保正确性、覆盖 /clear 同进程重探）。
  const selfProbeCheck = makeSelfProbeChecker(server, sid)
  setInterval(() => {
    pump(server, sid).catch(() => {})
    selfProbeCheck().catch(() => {})
  }, 2000).unref?.()
  pump(server, sid).catch(() => {})
  selfProbeCheck().catch(() => {}) // arm-read：startup 立即探一次（不依赖 keyspace）
```

- [ ] **Step 4: 跑测试确认通过 + 全套零回归**

Run: `cd plugins/intercom && bun test tests/channel-selfprobe.test.mjs`
Expected: PASS（6 pass）。
Run: `cd plugins/intercom && bun test`
Expected: 全绿（既有 633 + 新增，0 fail；确认未回归 `pump`/beat/channel 既有测试）。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/mcp/channel-server.impl.mjs plugins/intercom/tests/channel-selfprobe.test.mjs
git commit -m "feat(intercom): arm-read + 2s-poll self-probe checker with in-process dedup"
```

---

### Task 5: 钩子触发 `scripts/on-session-start.mjs`

**Files:**
- Modify: `plugins/intercom/scripts/on-session-start.mjs`
- Test: `plugins/intercom/tests/hook-session-start.test.mjs`（追加一条；沿用其现有装置）

**Interfaces:**
- Consumes: `requestSelfProbe`（Task 1）。
- Produces: SessionStart 钩子在注册后写探针标记（best-effort，不改钩子既有 exit-0 契约）。

- [ ] **Step 1: 写失败测试**

`tests/hook-session-start.test.mjs` 用 `runHook(script, input, extraEnv)`（`execFileSync` 子进程 spawn 钩子、传 `session_id`、`INTERCOM_PROJECT_DIR=dir` + NS 经 `process.env` 继承）。顶部 import 加 `import { readSelfProbe } from '../lib/selfprobe.mjs'`，追加：

```js
t('SessionStart 钩子注册后写下探针标记', async () => {
  runHook('on-session-start.mjs', { session_id: 'sidProbe', source: 'startup' })
  const ts = await readSelfProbe('sidProbe') // 测试进程与钩子子进程同 NS/PROJECT_DIR → 同 redisPrefix
  assert.ok(ts != null && Number.isFinite(ts), '钩子应写下可读的探针标记')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd plugins/intercom && bun test tests/hook-session-start.test.mjs`
Expected: FAIL（标记为 null——钩子尚未调 `requestSelfProbe`）。

- [ ] **Step 3: 写最小实现**

在 `plugins/intercom/scripts/on-session-start.mjs`：顶部 import 加 `import { requestSelfProbe } from '../lib/selfprobe.mjs'`；在 `ensureSessionRegistered(sid)`（:21）之后、`gc`（:23）附近加：

```js
  // channel 自检探针（spec §5）：请求 server 朝本会话发一条"实时接收就绪"自检。best-effort——
  // 写失败不阻塞会话启动（同 gc 的容错）。server 侧由 arm-read + 2s 轮询感知此标记后发探针。
  try { await requestSelfProbe(sid) } catch {}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd plugins/intercom && bun test tests/hook-session-start.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/scripts/on-session-start.mjs plugins/intercom/tests/hook-session-start.test.mjs
git commit -m "feat(intercom): SessionStart requests a channel self-probe (best-effort)"
```

---

### Task 6: 活文档同步

**Files:**
- Modify: `plugins/intercom/docs/ARCHITECTURE.md`（§8 新增小节）
- Modify: `plugins/intercom/CHANGELOG.md`（Added 条）
- Modify: `plugins/intercom/README.md`（channel 章节加一句）
- Modify: `plugins/intercom/docs/specs/2026-07-09-channel-self-probe-design.md`（§5.3 回写 poll-only 决定）

（无测试；文档任务。）

- [ ] **Step 1: ARCHITECTURE §8 加小节**

在 `docs/ARCHITECTURE.md` §8（channel 推送泵）末尾加一段"§8.x channel 自检探针"：概述 hook 标记（`selfprobe:<sid>`）→ server arm-read + 2s 轮询 → `pushSelfProbe` 纯正向诊断通知；进程内去重；不落 store；正向-only 语义与"信念不可撤销"边界（引 spec §9）；poll-only（keyspace 非必需）。

- [ ] **Step 2: CHANGELOG 加条**

在 `CHANGELOG.md` 加 `### Added`：`- **channel 自检探针**：SessionStart 请求 server 朝本会话发一条纯正向 <channel> 自检（⟦intercom:channel-ready⟧），让会话静默自知实时接收是否就绪；收到即自证、没收到不推论；不落 store、不改投递路径。`

- [ ] **Step 3: README channel 章节加句**

在 README「`channel` 实时推送」节加一句：说明每会话会自投一条自检、模型据此静默自知实时唤醒能力（收到=就绪、没收到不代表收发不可用）。

- [ ] **Step 4: 回写 spec §5.3**

在 spec §5.3 加一行注：`> plan 决定（sync-plan-with-impl）：实现取 poll-only（arm-read + 2s 轮询），不为探针扩展 subscribeKeyspace——keyspace 仅延迟优化、轮询保正确性；消解复审 M2/M3。`

- [ ] **Step 5: 提交**

```bash
git add -- plugins/intercom/docs/ARCHITECTURE.md plugins/intercom/CHANGELOG.md plugins/intercom/README.md plugins/intercom/docs/specs/2026-07-09-channel-self-probe-design.md
git commit -m "docs(intercom): document channel self-probe (ARCHITECTURE/CHANGELOG/README/spec sync)"
```

---

### Task 7: 真机验证（B1 生命周期 + 成对 billed E2E）

> **REQUIRED SUB-SKILL**：`e2e-coverage-and-oracles`（避免 smoke 止步握手、oracle 用 transcript）。真后端已预批准（记忆 `billed-real-backend-preapproved`）。这是真机/billed 手动验证，无确定性单测替代（正/负例只有真 CC 能验）。

**Files:**
- Modify: `plugins/intercom/docs/ACCEPTANCE.md`（新增自检验收项 + 勾选结果）
- Modify: `plugins/intercom/docs/specs/2026-07-09-channel-self-probe-design.md`（§10 回写 B1 实测结论）

- [ ] **Step 1: B1 — `/clear` 进程语义实测**

真机开一个装了 intercom 的 CC 会话，记录其 MCP server pid（`pgrep -af intercom-server.mjs` 或看 CC MCP 日志）。执行 `/clear`，再查 pid：**变了 = 重启式（arm-read 覆盖重探）；没变 = 同进程（hook 标记 + 轮询覆盖）**。把结论记入 spec §10 与 §5.1/§6 注。

- [ ] **Step 2: AC1 正例（带标志）**

CC 带 `--dangerously-load-development-channels plugin:intercom@xps-marketplace` 启动一会话 → 在 transcript / 会话上下文里 grep `⟦intercom:channel-ready⟧`：**应出现**一条 `<channel>` 自检事件（给冷启动留有界等待，如首活动前后）。

- [ ] **Step 3: AC2 负例（不带标志，与 AC1 配对作正控）**

同装置**不带**标志启动一会话 → transcript grep `⟦intercom:channel-ready⟧`：**不应出现**；且 `list`/`query` 未读不受影响、send 与钩子投递照常。**与 Step 2 成对比对**：证"带标志出现、不带标志不出现"，差异归因于标志、非机制坏死（否则 AC2 空洞）。

- [ ] **Step 4: AC3 `/clear` 重放（带标志）**

带标志会话内执行一次 `/clear` → 稍候（≤2s 轮询 + 冷启余量）transcript 应**重新**出现一条自检事件（据 Step 1 结论，由 arm-read 或 hook 标记+轮询覆盖）。

- [ ] **Step 5: 记录验收 + 提交**

把 Step 1–4 结论逐条写入 `docs/ACCEPTANCE.md`（新增「channel 自检探针」小节，勾选实测项 + 附证据/异常），并回写 spec §10 的 B1 结论。

```bash
git add -- plugins/intercom/docs/ACCEPTANCE.md plugins/intercom/docs/specs/2026-07-09-channel-self-probe-design.md
git commit -m "test(intercom): real-machine acceptance for channel self-probe (B1 + AC1-3 paired)"
```

---

## 依赖顺序

Task 1 → 2 → 3 → 4（4 依赖 1/3）→ 5（依赖 1）→ 6（依赖 1-5 落地）→ 7（依赖全部合入 + 真机）。1/2 可并行；3 依赖 2；4 依赖 1+3。
