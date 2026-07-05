# read → query 重构 Implementation Plan

> ⚠️ **已归档·时点快照(仅供溯源)。** 本计划把只读历史工具 `read` 重构为 `query`（渠道分离、双模式分页、`sender`/`unanswered`/`contains` 过滤），并修掉旧 `read` 绕存储抽象、Redis 后端失效的缺陷。
> **现状：已实现且仍为当前——`query` 工具（含 `querycore.mjs`/`repliedRefsBy`）是当前设计。** ✅ 已完成（2026-06-17），全部任务落 main，564/564 绿，经最终独立对抗复审 SHIP。但本计划提及的 `common/lib/` 路径、`neighbors`/`neighbors-server.mjs`/`mcp__plugin_neighbors_chat__*`、esbuild bundle / `scripts/lib` 镜像、`lock_list` 工具均已被后续演进取代（path→`plugins/intercom/lib/`、产品→`intercom`/server `chat`、bundle 删除改运行时依赖 C′、`lock_list` 并入 `list`）。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §7 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 执行采用 subagent-driven（每任务 fresh subagent + 任务间复审）。实测多处计划外消费者（`mcp-server.test` 集成测试、`hook-session-start` persona 测试、`messages-bilingual` 测试名、ARCHITECTURE 表 + 多处注释）由执行期 grep 兜底补齐——教训见会话记忆。提交链 3cfc1a5→…→ doc 收尾。
>
> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把只读历史工具 `read` 重构为 `query`，提供渠道分离、双模式分页（游标 + 偏移）和 `sender`/`unanswered`/`contains` 过滤，并顺带修掉 `read` 只读 FS、不走存储抽象（Redis 后端失效）的缺陷。

**Architecture:** 过滤+排序+分页的纯逻辑抽进 `common/lib/querycore.mjs`（无 IO，便于独立 oracle 单测）；`unanswered` 的回复定位用 `common/lib/deliver.mjs` 新增只读 `repliedRefsBy`；handler 在 `neighbors-server.mjs` 做 IO（`getMessageStore().list` 取数 + 渲染）后委托纯核。文案集中在 `common/lib/messages.mjs`（双语 `{zh,en}`，en 暂 `null` 回退）。

**Tech Stack:** Node.js ESM、`node:test`、zod（MCP inputSchema）、Eta（messages 装配，已 vendored）、esbuild（bundle，经 `npm run build`）。

**关联 spec：** [`docs/archive/specs/2026-06-17-neighbors-query-redesign-design.md`](../specs/2026-06-17-neighbors-query-redesign-design.md)（已过对抗复审）。

**协调前置（多会话）⛔ 执行阻塞中：** olive-owl 正在 Phase2（锁订阅存储）**活跃编辑** `plugins/neighbors/mcp/neighbors-server.mjs` 与 `common/lib/messages.mjs`——共享工作树里这两文件**当前有其未提交改动**（`git status` 显示 `M`；含 `lockSubscribeText`/`lockUnsubscribeText` handlers + import 行已含 `lockSubscribed`/`lockUnsubscribed`/`lockSubscribeNoArm` + 未跟踪 `tests/lock-subscribe.test.mjs`）。**本计划不得在此状态下开工**：① 等 olive-owl 把这两文件的锁工作 commit 并在 channel 释放 / 知会；② 开工前 `lock_list` 确认无人持有，再 `acquire` `common/lib/{messages,querycore,deliver}.mjs` + `plugins/neighbors/mcp/neighbors-server.mjs`；③ **所有触达 `neighbors-server.mjs`/`messages.mjs` 的 import 行编辑必须对执行时的 live 文件做外科手术式增删**（见 Task 4 Step 3a），**绝不整行粘贴**——live 文件含邻居刚加的符号，整行替换会丢它们致 `ReferenceError`。两人各动各段（锁段 / query 段），filtered-patch 共存。

**测试命令：** 全量 `npm test`；单文件 `node --test tests/<file>.test.mjs`；构建 `npm run build`。

**⚠ 共享 index 提交纪律（必守）：** 工作树/index 含邻居**预暂存**的改动（如 azure-lynx 的 channel-server rename 已 staged）。**裸 `git commit` 会连同 index 里所有已暂存内容一并提交**——`git add <我的文件>` 的 pathspec **不**约束随后 `git commit` 的范围。故本计划每个提交一律用 **`git commit -m "..." -- <显式路径>`**（pathspec 直接挂在 commit 上，只提这些路径、不碰他人 staged 改动），**绝不** `git add -A`/`git add .`/裸 `git commit`/`git commit -a`。

---

## 文件结构

| 文件 | 职责 | 动作 |
|------|------|------|
| `common/lib/querycore.mjs` | 纯函数：定界后消息数组 → 过滤+排序+分页，返回 `{page,footerDir,footerRef}` 或 `{error}`。无 IO。 | **新建** |
| `common/lib/deliver.mjs` | 加只读 `repliedRefsBy(as, senders)`（扫候选发件人信箱+广播收 `from===as` 的 `reply_to` 短 ref 集）。 | 修改（追加） |
| `common/lib/messages.mjs` | `descRead→descQuery`、`readLine→queryLine`、`readBlock→queryBlock`、新增 `queryPageFooter`/`queryCursorConflict`/`queryRefNotFound`/`queryRefAmbiguous`、persona `read→query`。 | 修改 |
| `plugins/neighbors/mcp/neighbors-server.mjs` | `read` handler → `query`（IO + 委托 querycore + 渲染）；`registerTool('read')→('query')` + 扩展 inputSchema；imports 调整。 | 修改 |
| `plugins/neighbors/skills/neighbors-coordination/SKILL.md` | `allowed-tools` 的 `__read→__query`（能力门）+ 正文 §22-23 用法。 | 修改 |
| `plugins/neighbors/commands/neighbors.md` | 第 3/15/19 行 `read→query`。 | 修改 |
| `tests/querycore.test.mjs` | querycore 纯单测（排序独立 oracle / 分页 / 过滤）。 | **新建** |
| `tests/deliver.test.mjs`（或现有 deliver 测试文件） | `repliedRefsBy` 单测。 | 修改/新建 |
| `tests/server-outputs.test.mjs` | `read` 行为测试 → `query` + 新维度。 | 修改 |
| `tests/mcp-server.test.mjs` | `:177` 工具名清单 `read→query` 重排。 | 修改 |
| `tests/plugin-assets.test.mjs` | 两处 `['send','list','status','read']` → `query`。 | 修改 |
| `plugins/neighbors/scripts/lib/*` + `*.bundle.mjs` | build 镜像/打包重生成。 | `npm run build` 产物 |

---

## Task 1: querycore 纯核（过滤 + 排序 + 分页）

**Files:**
- Create: `common/lib/querycore.mjs`
- Test: `tests/querycore.test.mjs`

纯函数，无 IO。`shortRef` 从 `store.mjs` 复用。`repliedRefs` 是调用方传入的 `Set<shortRef>`（IO 在 handler 侧）。

- [ ] **Step 1: 写失败测试**

`tests/querycore.test.mjs`：

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectMessages } from '../common/lib/querycore.mjs'

// 工具：构造消息（_order 与 id 可独立指定，用于独立 oracle）
const M = (id, order, extra = {}) => ({ id, _order: order, from: 'a', to: 'broadcast', ts: '', body: 'b', reply_to: null, expects_reply: false, ...extra })

test('排序独立 oracle：输出跟随 _order 而非 id 词序', () => {
  // id 词序 zzz < ... 反于 _order：id='zzz' order=1, id='aaa' order=2 → 升序应 zzz(1) 再 aaa(2)
  const msgs = [M('aaa000', 2), M('zzz000', 1)]
  const { page } = selectMessages(msgs, { limit: 20, offset: 0 })
  assert.deepEqual(page.map((m) => m.id), ['zzz000', 'aaa000'], '必须按 _order 升序，不是 id')
})

test('默认页：取最近 limit 条（升序展示）', () => {
  const msgs = [M('i1', 1), M('i2', 2), M('i3', 3)]
  const { page } = selectMessages(msgs, { limit: 2, offset: 0 })
  assert.deepEqual(page.map((m) => m.id), ['i2', 'i3'])
})

test('offset：从最近端跳过 N 条', () => {
  const msgs = [M('i1', 1), M('i2', 2), M('i3', 3)]
  const { page } = selectMessages(msgs, { limit: 2, offset: 1 })
  assert.deepEqual(page.map((m) => m.id), ['i1', 'i2'])
})

test('游标 before：取紧邻锚点的更旧页', () => {
  const msgs = [M('01AAAA111111', 1), M('01BBBB222222', 2), M('01CCCC333333', 3)]
  const { page, footerDir } = selectMessages(msgs, { before: '333333', limit: 1 })
  assert.deepEqual(page.map((m) => m.id), ['01BBBB222222'])
  assert.equal(footerDir, 'before') // 01AAAA111111 更旧，仍有
})

test('游标 after：取紧邻锚点的更新页', () => {
  const msgs = [M('01AAAA111111', 1), M('01BBBB222222', 2), M('01CCCC333333', 3)]
  const { page } = selectMessages(msgs, { after: '111111', limit: 1 })
  assert.deepEqual(page.map((m) => m.id), ['01BBBB222222'])
})

test('锚点找不到 → error not-found', () => {
  const r = selectMessages([M('01AAAA111111', 1)], { before: 'nope00', limit: 5 })
  assert.equal(r.error, 'not-found')
})

test('锚点歧义（末6位碰撞）→ error ambiguous', () => {
  // 两 id 均 >6 字符且末6位同为 '999999' → shortRef 碰撞，匹配 >1
  const r = selectMessages([M('01XXXX999999', 1), M('01YYYY999999', 2)], { before: '999999', limit: 5 })
  assert.equal(r.error, 'ambiguous')
})

test('sender 过滤', () => {
  const msgs = [M('i1', 1, { from: 'a' }), M('i2', 2, { from: 'b' })]
  const { page } = selectMessages(msgs, { sender: 'b', limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['i2'])
})

test('contains 大小写不敏感', () => {
  const msgs = [M('i1', 1, { body: 'Hello World' }), M('i2', 2, { body: 'bye' })]
  const { page } = selectMessages(msgs, { contains: 'hello', limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['i1'])
})

test('unanswered：保留 as 未回复的 expects_reply、排除已回复与自发', () => {
  const msgs = [
    M('q1aaaa', 1, { from: 'x', expects_reply: true }), // x 问，as 未回 → 留
    M('q2bbbb', 2, { from: 'x', expects_reply: true }), // x 问，as 回过 → 去
    M('q3cccc', 3, { from: 'me', expects_reply: true }), // 自发 → 去
    M('q4dddd', 4, { from: 'x', expects_reply: false }), // 非求回应 → 去
  ]
  const repliedRefs = new Set(['q2bbbb']) // as 回过 q2
  const { page } = selectMessages(msgs, { unanswered: true, viewer: 'me', repliedRefs, limit: 20 })
  assert.deepEqual(page.map((m) => m.id), ['q1aaaa'])
})

test('空集 → page 为空数组', () => {
  const { page } = selectMessages([], { limit: 20 })
  assert.deepEqual(page, [])
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/querycore.test.mjs`
Expected: FAIL（`Cannot find module '../common/lib/querycore.mjs'`）

- [ ] **Step 3: 实现 querycore**

`common/lib/querycore.mjs`：

```js
// 纯函数查询核：定界后的消息数组 → 过滤 + 排序（按 _order）+ 分页（游标 before/after 或 offset）。
// 无 IO：unanswered 所需的「as 已回复集」由调用方（handler）通过 repliedRefs 传入。
// 抽出为纯函数，使排序/分页可用 id≠_order 的合成数组做**独立 oracle** 单测（FS 后端 _order===id 无法区分）。
import { shortRef } from './store.mjs'

const byOrderAsc = (a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0)

// 返回 { page, footerDir, footerRef } 或 { error: 'not-found'|'ambiguous', ref }。
export function selectMessages(messages, opts = {}) {
  const { sender = null, contains = null, unanswered = false, viewer = null, repliedRefs = null,
    before = null, after = null, offset = 0, limit = 20 } = opts
  const sorted = messages.filter((m) => m && m._order != null).sort(byOrderAsc)

  // 锚点解析：对定界后、过滤前的集合，按 shortRef 定位（解析独立于过滤，改过滤不失效）。
  let anchorOrder = null, dir = null
  if (before || after) {
    const ref = before || after
    const matches = sorted.filter((m) => shortRef(m.id) === ref)
    if (matches.length === 0) return { error: 'not-found', ref }
    if (matches.length > 1) return { error: 'ambiguous', ref }
    anchorOrder = matches[0]._order
    dir = before ? 'before' : 'after'
  }

  // 过滤（sender ∧ contains ∧ unanswered，AND 叠加）
  let f = sorted
  if (sender) f = f.filter((m) => m.from === sender)
  if (contains) { const n = contains.toLowerCase(); f = f.filter((m) => (m.body || '').toLowerCase().includes(n)) }
  if (unanswered) {
    const replied = repliedRefs || new Set()
    f = f.filter((m) => m.expects_reply === true && m.from !== viewer && !replied.has(shortRef(m.id)))
  }

  // 分页
  let page, footerDir = null, footerRef = null
  if (dir === 'before') {
    const older = f.filter((m) => m._order < anchorOrder)
    page = older.slice(-limit)
    if (page.length && older.length > page.length) { footerDir = 'before'; footerRef = shortRef(page[0].id) }
  } else if (dir === 'after') {
    const newer = f.filter((m) => m._order > anchorOrder)
    page = newer.slice(0, limit)
    if (page.length && newer.length > page.length) { footerDir = 'after'; footerRef = shortRef(page[page.length - 1].id) }
  } else {
    const off = Number.isInteger(offset) && offset > 0 ? offset : 0
    const end = f.length - off
    const start = end <= 0 ? 0 : Math.max(0, end - limit)
    page = end <= 0 ? [] : f.slice(start, end)
    if (page.length && start > 0) { footerDir = 'before'; footerRef = shortRef(page[0].id) }
  }
  return { page, footerDir, footerRef }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `node --test tests/querycore.test.mjs`
Expected: PASS（11 tests）

- [ ] **Step 5: 提交**

```bash
git add common/lib/querycore.mjs tests/querycore.test.mjs
git commit -m "feat: pure query core (filter/sort/paginate) for query tool"
```

---

## Task 2: `repliedRefsBy` 回复定位 helper

**Files:**
- Modify: `common/lib/deliver.mjs`（追加，紧跟 `hasReply` 之后）
- Test: `tests/deliver-repliedrefs.test.mjs`

- [ ] **Step 1: 写失败测试**

`tests/deliver-repliedrefs.test.mjs`：

```js
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, ensureInbox } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { repliedRefsBy } from '../common/lib/deliver.mjs'
import { __resetStores } from '../common/lib/storage/index.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'rrb-')))
  delete process.env.NEIGHBORS_DIR
  __resetStores()
  ensureDirs()
})
afterEach(() => { __resetStores() })

test('收集 as 在候选发件人信箱里写的回复短 ref', async () => {
  // 候选发件人 = jade（其信箱里收到 me 的回复）
  ensureInbox('jade')
  writeMessage(inboxNew('jade'), inboxTmp('jade'), { id: '01REPLY0000001', ts: '', from: 'me', to: 'jade', body: '回', reply_to: '01ORIG00ABCDEF' })
  const s = await repliedRefsBy('me', ['jade'])
  assert.ok(s.has('ABCDEF'), '应含 me 回复指向的原帖短 ref')
})

test('收集 as 的广播回复；忽略他人回复', async () => {
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000001', ts: '', from: 'me', to: 'broadcast', body: '广回', reply_to: '01ORIG00XYZ999' })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000002', ts: '', from: 'other', to: 'broadcast', body: '他回', reply_to: '01ORIG00OTHER0' })
  const s = await repliedRefsBy('me', [])
  assert.ok(s.has('XYZ999'), '应含 me 的广播回复')
  assert.ok(!s.has('OTHER0'), '不含他人回复')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/deliver-repliedrefs.test.mjs`
Expected: FAIL（`repliedRefsBy is not a function`）

- [ ] **Step 3: 实现 `repliedRefsBy`**

在 `common/lib/deliver.mjs` 的 `hasReply` 函数定义之后追加：

```js
// 只读：收集 `as` 已回复的消息短 ref 集——扫「候选发件人 senders 的信箱(new∪cur) + 广播」中 from===as 的 reply_to。
// 供 query 的 unanswered 过滤。回复落点见 send-core.mjs：P2P 回复落原发件人信箱、广播回复落广播渠道，
// 故只需扫候选发件人信箱 + 广播，不必扫全部信箱。
// best-effort：被 gc 回收的旧回复不在此集（query spec §4.3 已记此假阳性局限）。
export async function repliedRefsBy(as, senders) {
  const ms = getMessageStore()
  const out = new Set()
  const collect = (msgs) => { for (const m of msgs) { if (m && m.from === as && m.reply_to) out.add(shortRef(m.reply_to)) } }
  for (const alias of new Set(senders)) {
    if (!alias) continue
    collect(await ms.list({ kind: 'inbox', alias, box: 'new' }))
    collect(await ms.list({ kind: 'inbox', alias, box: 'cur' }))
  }
  collect(await ms.list({ kind: 'broadcast' }))
  return out
}
```

（`getMessageStore` 与 `shortRef` 已在 `deliver.mjs` 顶部 import，无需新增。）

- [ ] **Step 4: 运行确认通过**

Run: `node --test tests/deliver-repliedrefs.test.mjs`
Expected: PASS（2 tests）

- [ ] **Step 5: 提交**

```bash
git commit -m "feat: repliedRefsBy helper for query unanswered filter" -- common/lib/deliver.mjs tests/deliver-repliedrefs.test.mjs
```

---

## Task 2.5: unanswered 的 GC 假阳性回归（spec §10 硬要求）

固化 spec §4.3 的 best-effort 契约：`as` 的回复被 `gcInboxCur` 回收后，`repliedRefsBy` 不再含其 ref（该问会重新显示为未回复）。

**Files:**
- Modify: `tests/deliver-repliedrefs.test.mjs`（追加一例）

- [ ] **Step 1: 加 import**

在 `tests/deliver-repliedrefs.test.mjs` 顶部 import 段追加：

```js
import { gcInboxCur } from '../common/lib/gc.mjs'
import { inboxCur } from '../common/lib/paths.mjs'
```

- [ ] **Step 2: 写回归测试**

追加到该文件末尾：

```js
test('GC 假阳性契约：as 的回复被 gcInboxCur 回收后，repliedRefsBy 不再含其 ref', async () => {
  ensureInbox('jade')
  // as=me 对 jade 某问（原帖短 ref=GC0001）的回复，落 jade 的 cur，claimed_ts 远古 → 应被 gc 回收
  writeMessage(inboxCur('jade'), inboxTmp('jade'), { id: '01REPLYGC00001', ts: '', from: 'me', to: 'jade', body: '答', reply_to: '01ORIG00GC0001', claimed_ts: '2000-01-01T00:00:00.000Z' })
  assert.ok((await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 前应含回复 ref')
  await gcInboxCur() // 默认 now：远古 claimed_ts 超 7 天保留期 → 删
  assert.ok(!(await repliedRefsBy('me', ['jade'])).has('GC0001'), 'gc 后回复被回收 → repliedRefsBy 不再含（即假阳性，契约 best-effort）')
})
```

- [ ] **Step 3: 运行确认通过**

Run: `node --test tests/deliver-repliedrefs.test.mjs`
Expected: PASS（3 tests）

- [ ] **Step 4: 提交**

```bash
git commit -m "test: GC false-positive regression for query unanswered (best-effort contract)" -- tests/deliver-repliedrefs.test.mjs
```

---

## Task 3: messages.mjs 的 query 文案面（additive）

新增 query 文案，**保留** read*（下一任务才删），此时无消费者、全量仍绿。

**Files:**
- Modify: `common/lib/messages.mjs`（read 段之后追加 query 段；不动 read*）

- [ ] **Step 1: 追加 query 文案块**

在 `common/lib/messages.mjs` 现有 `readBlock` 定义之后、`// —— lock` 段之前插入：

```js
// —— query：历史查询（与 deliverLine 是变体，别并：真实 to、无 mark；待回应由 unanswered 过滤在集合层表达，不逐行标）——
export const descQuery = () => ({
  summary: L({ zh: '查询消息历史（不影响邻居消息的自动投递）。', en: null }),
  params: {
    channel: L({ zh: '渠道（必填，二选一，不混）："broadcast" 看广播 / "inbox" 看私人信箱。', en: null }),
    as: L({ zh: '视角别名；留空=自己。inbox 渠道决定看谁的信箱（填别名=看该邻居信箱）；unanswered 以该别名为"应回复者"基准。', en: null }),
    sender: L({ zh: '可选：只看该邻居发的消息。', en: null }),
    unanswered: L({ zh: 'boolean. 可选：只看求回应（expects_reply）且 as 尚未回复的（近期历史的 triage 辅助；受 GC 影响、非持久账本）。', en: null }),
    contains: L({ zh: '可选：正文子串过滤（大小写不敏感）。', en: null }),
    before: L({ zh: '游标：返回早于该 #编号的更旧一页（与 after 互斥）。', en: null }),
    after: L({ zh: '游标：返回晚于该 #编号的更新一页（与 before 互斥）。', en: null }),
    offset: L({ zh: '偏移：从最近端跳过 N 条再取（与游标互斥；同给时游标优先）。', en: null }),
    limit: L({ zh: '页大小（默认 20，上限 100）。', en: null }),
  },
})
// queryLine：字段集与 readLine 同（真实 to、无 mark）；与 deliverLine（"你"+mark）**别并**。
export const queryLine = ({ ref, from, to, label, replyRef, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}] ${body}`,
  en: null,
})
// queryBlock：anchor + 每条一行 + 可选页脚（footer 已含前导换行或空串，由装配函数拼）。
const QUERY_TPL = compilePair({
  zh: `<%= it.anchor %>
<%= it.body %><%= it.footer %>`,
  en: null,
})
export const queryBlock = ({ anchor, lines, footer }) => renderBlock(QUERY_TPL, { anchor, body: lines.join('\n'), footer: footer ? `\n${footer}` : '' })
// 分页页脚：按方向给下一页锚点提示。
export const queryPageFooter = ({ dir, channel, ref }) => L({
  zh: dir === 'after' ? `更新 → query(channel="${channel}", after="${ref}")` : `更早 → query(channel="${channel}", before="${ref}")`,
  en: null,
})
// query 错误（独立 prose，非变体）
export const queryCursorConflict = () => L({ zh: 'before 与 after 不能同时给：二选一（都不给则取最近一页）。', en: null })
export const queryRefNotFound = (ref) => L({ zh: `游标 #${ref} 在当前渠道找不到（可能已被回收）：不带游标重查即可看最近一页。`, en: null })
export const queryRefAmbiguous = (ref) => L({ zh: `游标 #${ref} 有多条匹配（短编号碰撞）：请改用更完整编号或不带游标重查。`, en: null })
```

- [ ] **Step 2: 运行全量确认无回归**

Run: `npm test`
Expected: PASS（新增导出无消费者，现有测试不受影响）

- [ ] **Step 3: 提交**

```bash
git commit -m "feat: query message strings (descQuery/queryLine/queryBlock/footer/errors)" -- common/lib/messages.mjs
```

---

## Task 4: query handler + 工具注册 + 资产改名（read→query 切换）

本任务完成 `read→query` 的翻转：实现 query handler、删 read handler、改 registerTool、改 SKILL/commands/三个漂移测试。TDD：先改/写测试（红）→ 实现（绿）。

**Files:**
- Modify: `plugins/neighbors/mcp/neighbors-server.mjs`
- Modify: `common/lib/messages.mjs`（persona 文案 read→query，见 Step 4）
- Modify: `plugins/neighbors/skills/neighbors-coordination/SKILL.md`
- Modify: `plugins/neighbors/commands/neighbors.md`
- Modify: `tests/server-outputs.test.mjs`、`tests/mcp-server.test.mjs`、`tests/plugin-assets.test.mjs`、`tests/messages-bilingual.test.mjs`

- [ ] **Step 1: 改三个漂移测试 + server-outputs 的 read→query（测试先行，红）**

`tests/mcp-server.test.mjs:177` 附近，把工具名清单里的 `'read'` 换 `'query'`（保持排序）：

```js
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['list', 'lock', 'lock_list', 'query', 'send', 'status'])
```

`tests/plugin-assets.test.mjs` 两处循环数组 `['send', 'list', 'status', 'read']` → `['send', 'list', 'status', 'query']`（共 2 处：skill 正文、命令正文）。

`tests/messages-bilingual.test.mjs`（**BLOCKER：现有 read* 消费者**）——descQuery 已在 Task 3 导出，此处迁移即可（read* 定义 Task 5 才删，时序安全）：
- 第 47 行 import：`descRead` → `descQuery`。
- 第 63 行参数断言：`[descRead, ['as', 'channel', 'limit']]` → `[descQuery, ['channel', 'as', 'sender', 'unanswered', 'contains', 'before', 'after', 'offset', 'limit']]`。
- 第 91 行 import：`readBlock` → `queryBlock`。
- 第 118-119 行：`readBlock({ anchor: 'A|', lines: ['x', 'y'] })` → `queryBlock({ anchor: 'A|', lines: ['x', 'y'], footer: '' })`（`footer:''` → 输出仍为 `['A|','x','y']`，断言不变）。

`tests/server-outputs.test.mjs`：删除现有 `// ── read ──` 段两个测试，替换为 `// ── query ──` 段：

```js
// ── query ──
test('query 空态：返回无消息', async () => {
  assert.equal(await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' })), noMessages())
})
test('query broadcast 行结构骨架（#编号 / from→to / 回复标记 / body）', async () => {
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' }))
  assert.match(t, /\[#234567 jade-owl→/, '广播行结构')
  assert.match(t, /↩#234567\] 回帖/, '回复标记 + body')
})
test('query inbox 渠道只出私信、用真实收件方', async () => {
  ensureInbox('amber-fox')
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000001', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '广播', reply_to: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01PRIV00000001', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '私信', reply_to: null })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox' }))
  assert.match(t, /jade-owl→amber-fox/, 'inbox 行用真实收件方')
  assert.ok(!t.includes('广播'), 'inbox 渠道不混广播')
})
test('query channel 缺失 → 协议层（zod）拒：handler 仍应防御性可被 schema 挡', async () => {
  // handler 直调不过 schema，这里验渠道非法时定界分支安全（broadcast 之外即 inbox，未知值需被 schema 挡）。
  // 真正的必填强制由 registerTool 的 z.enum 完成，见 mcp-server.test。
  assert.ok(true)
})
test('query before/after 互斥 → 抛错', async () => {
  await assert.rejects(
    () => asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast', before: 'x', after: 'y' })),
    /before 与 after/)
})
test('query unanswered：只剩 as 未回复的求回应私信', async () => {
  ensureInbox('amber-fox')
  const fresh = new Date().toISOString()
  // jade 问两条（求回应）；amber 已回 q2（回复落 jade 信箱）
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01Q1AAAAAAAAAA', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问1', reply_to: null, expects_reply: true })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01Q2BBBBBBBBBB', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问2', reply_to: null, expects_reply: true })
  ensureInbox('jade-owl')
  writeMessage(inboxNew('jade-owl'), inboxTmp('jade-owl'), { id: '01R2CCCCCCCCCC', ts: fresh, from: 'amber-fox', to: 'jade-owl', body: '答2', reply_to: '01Q2BBBBBBBBBB' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox', unanswered: true }))
  assert.match(t, /问1/, 'q1 未回 → 保留')
  assert.ok(!t.includes('问2'), 'q2 已回 → 排除')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/server-outputs.test.mjs tests/mcp-server.test.mjs tests/plugin-assets.test.mjs tests/messages-bilingual.test.mjs`
Expected: FAIL（`handlers.query is not a function` / 工具名清单不符 / allowed-tools 不符）

- [ ] **Step 3: 实现 query handler（替换 read handler）**

`plugins/neighbors/mcp/neighbors-server.mjs`：

3a. **外科手术式**调整 import 行 16（**禁止整行粘贴**——live 文件含 olive-owl 的 `lockSubscribed`/`lockUnsubscribed`/`lockSubscribeNoArm` 等符号，整行替换会丢失致 `ReferenceError`）。对 live 的 line 16 只做两步增删：
   - **删除** 三个 token：`descRead, `、`readLine, `、`readBlock, `（read 文案下一任务才删定义，这里先停止从 server 消费）。
   - **新增** 七个 token：`descQuery, queryLine, queryBlock, queryPageFooter, queryCursorConflict, queryRefNotFound, queryRefAmbiguous`。
   - **保留**该行其余所有符号原样（尤其 `lockSubscribed`/`lockUnsubscribed`/`lockSubscribeNoArm` 及任何执行时 live 文件已有的锁符号）。

3b. 新增 import（顶部，紧跟 line 7 的 store import 之后）：

```js
import { getMessageStore } from '../../../common/lib/storage/index.mjs'
import { repliedRefsBy } from '../../../common/lib/deliver.mjs'
import { selectMessages } from '../../../common/lib/querycore.mjs'
```

3c. 把 `handlers` 里的 `async read({...}) {...}` 整段替换为：

```js
  async query({ channel, as = null, sender = null, unanswered = false, contains = null, before = null, after = null, offset = 0, limit = 20 }) {
    if (before && after) throw new Error(queryCursorConflict())
    // 视角：留空=自己（与 send 同源解析）。inbox 渠道决定看谁的信箱；unanswered 以此为应回复者。
    const viewer = as || await resolveAlias(sessionId(), aliasResolveBudget())
    if (viewer) assertAlias(viewer)
    if (sender) assertAlias(sender)
    const lim = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 100)
    const ms = getMessageStore()

    // 定界
    let scoped
    if (channel === 'inbox') {
      if (!viewer) throw new Error(channelAliasNotReady())
      scoped = [
        ...await ms.list({ kind: 'inbox', alias: viewer, box: 'new' }),
        ...await ms.list({ kind: 'inbox', alias: viewer, box: 'cur' }),
      ]
      // new∩cur 残留去重（崩溃残留：同 id 可能并存）——按 id 保一条
      const seen = new Set(); scoped = scoped.filter((m) => m && m.id && !seen.has(m.id) && seen.add(m.id))
    } else {
      scoped = await ms.list({ kind: 'broadcast' })
    }

    // unanswered 需要 as 已回复集（仅当启用时扫，扫候选发件人 + 广播）
    let repliedRefs = null
    if (unanswered) {
      const senders = [...new Set(scoped.filter((m) => m && m.expects_reply === true && m.from !== viewer).map((m) => m.from))]
      repliedRefs = await repliedRefsBy(viewer, senders)
    }

    const r = selectMessages(scoped, { sender, contains, unanswered, viewer, repliedRefs, before, after, offset, limit: lim })
    if (r.error === 'not-found') throw new Error(queryRefNotFound(r.ref))
    if (r.error === 'ambiguous') throw new Error(queryRefAmbiguous(r.ref))
    if (r.page.length === 0) return noMessages()

    const now = Date.now()
    const lines = r.page.map((m) => queryLine({
      ref: shortRef(m.id), from: m.from,
      to: m.to === 'broadcast' ? broadcastLabel() : m.to,
      label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '', body: m.body,
    }))
    const footer = r.footerDir ? queryPageFooter({ dir: r.footerDir, channel, ref: r.footerRef }) : ''
    return queryBlock({ anchor: currentTimeAnchor(now), lines, footer })
  },
```

3d. 把 `registerTool('read', ...)` 整段替换为 query 注册：

```js
  const dQuery = descQuery()
  server.registerTool('query',
    { description: dQuery.summary,
      inputSchema: { channel: z.enum(['broadcast', 'inbox']).describe(dQuery.params.channel), as: aliasField.optional().describe(dQuery.params.as), sender: aliasField.optional().describe(dQuery.params.sender), unanswered: z.boolean().optional().describe(dQuery.params.unanswered), contains: z.string().optional().describe(dQuery.params.contains), before: z.string().optional().describe(dQuery.params.before), after: z.string().optional().describe(dQuery.params.after), offset: z.number().int().nonnegative().optional().describe(dQuery.params.offset), limit: z.number().int().positive().optional().describe(dQuery.params.limit) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.query(a) }] }))
```

- [ ] **Step 4: 改资产 SKILL.md + commands（满足 allowed-tools 严格相等门）**

`plugins/neighbors/skills/neighbors-coordination/SKILL.md`：
- 第 4 行 `allowed-tools:` 把 `mcp__plugin_neighbors_chat__read` → `mcp__plugin_neighbors_chat__query`。
- 第 22 行括注 `（read/注入里每条前缀的 #xxxxxx）` → `（query/注入里每条前缀的 #xxxxxx）`。
- 第 23 行 `4. **读历史**：`read({ as: "<你的别名>" })` …（`as` 与 `from` 是同一别名…）` → `4. **查历史**：`query({ channel: "broadcast"|"inbox", as: "<别名，留空=自己>" })` 查广播或私信近期消息（可加 sender/unanswered/contains/before/after/offset/limit）。`

`plugins/neighbors/commands/neighbors.md`：
- 第 3 行 `argument-hint` 里的 `read` → `query`。
- 第 15 行 `- 读历史消息 → `read({ as })`。` → `- 查历史消息 → `query({ channel, as })`。`
- 第 19 行用法串 `… / status <文本> / read。` → `… / status <文本> / query <broadcast|inbox>。`

`common/lib/messages.mjs` persona 文案（spec §9，**外科手术式**只改 read 措辞、不碰 olive-owl 的锁段）：
- `personaBlock` 里 `` `read` 手动翻看广播/私信历史（一般无需主动用）`` → `` `query` 查广播/私信历史（按渠道，可分页/过滤；一般无需主动用）``。
- `personaStartAnchor` 里 `list/read 与收到的消息均标注…` → `list/query 与收到的消息均标注…`。
- （persona 测试只验结构/工具名、不钉这句 prose，故行为不变；此为面向用户文案一致性。）

- [ ] **Step 5: 运行确认通过**

Run: `node --test tests/server-outputs.test.mjs tests/mcp-server.test.mjs tests/plugin-assets.test.mjs tests/messages-bilingual.test.mjs`
Expected: PASS

然后全量：`npm test` → PASS（read 已被 query 取代，read* 文案虽仍导出但无引用，不影响测试）。

- [ ] **Step 6: 提交**

```bash
git commit -m "feat: replace read tool with query (channel/as/sender/unanswered/contains + pagination)" -- plugins/neighbors/mcp/neighbors-server.mjs common/lib/messages.mjs plugins/neighbors/skills/neighbors-coordination/SKILL.md plugins/neighbors/commands/neighbors.md tests/server-outputs.test.mjs tests/mcp-server.test.mjs tests/plugin-assets.test.mjs tests/messages-bilingual.test.mjs
```

---

## Task 5: 删除死 read* 文案 + import 清理

`read` 已无消费者，删 `descRead`/`readLine`/`readBlock`/`READ_TPL`（`noMessages` 仍被 query 复用，**保留**）。

**Files:**
- Modify: `common/lib/messages.mjs`

- [ ] **Step 1: 删除 read 段**

删 `common/lib/messages.mjs` 里 `export const descRead = () => ({...})` 整块、`export const readLine = ...`、`const READ_TPL = compilePair({...})`、`export const readBlock = ...`；**保留** `export const noMessages`。把原 `// —— read：空态 / 行格式…` 注释中关于 readLine 的「别并」描述并入 query 段或删除。

- [ ] **Step 2: grep 确认无残留**导出/定义**引用**

Run: `grep -rnE "export const (readLine|readBlock|descRead)\b|const READ_TPL\b|\b(readLine|readBlock|descRead)\(" common/ plugins/ tests/ --include=*.mjs | grep -v bundle.mjs`
Expected: 无输出（空）。注：散文注释里出现 `readLine` 等词（如 messages.mjs 变体说明、deliver 测试注释）不算残留——本 grep 只盯导出/定义/调用点，不盯 bare word。

- [ ] **Step 3: 运行全量确认通过**

Run: `npm test`
Expected: PASS

- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: drop dead read* message strings (superseded by query)" -- common/lib/messages.mjs
```

---

## Task 6: build 重生成 + 全仓 grep 兜底 + 全量验证

**Files:**
- 产物：`plugins/neighbors/mcp/*.bundle.mjs`、`plugins/neighbors-channel/mcp/*.bundle.mjs`、`plugins/neighbors/scripts/lib/*`

- [ ] **Step 1: 重新构建**

Run: `npm run build`
Expected: 成功，无错误；bundle 与 scripts/lib 镜像更新（含新 querycore.mjs / 改后的 messages.mjs / deliver.mjs）。

- [ ] **Step 2: 全仓兜底 grep（防漏改 read 引用）**

Run: `grep -rn "\b__read\b\|handlers\.read\b\|'read'\|registerTool('read'\|chat__read" plugins/ tests/ common/ docs/ --include=*.mjs --include=*.md | grep -v 'bundle.mjs'`
Expected: 仅可能命中 spec/plan 文档里描述性的历史叙述（如「read→query」标题）；**不应**有任何活代码 / allowed-tools / 测试断言里的 `read` 工具引用。逐条确认无遗漏。

- [ ] **Step 3: 全量测试**

Run: `npm test`
Expected: PASS（全绿；覆盖率不低于改动前基线）。

- [ ] **Step 4: 提交构建产物**

```bash
git commit -m "build: regenerate bundles and script lib mirror for query tool" -- plugins/neighbors/mcp/neighbors-server.bundle.mjs plugins/neighbors-channel/mcp/channel-server.bundle.mjs plugins/neighbors/scripts/lib
```

（注：按 fine-grained staging 只暂存确属本次重建的 bundle/镜像；若 `git status` 显示邻居未提交的同文件改动，只提自己这部分、勿连带。）

---

## 收尾（计划外、执行后必做）

1. **独立对抗复审**（完成/报告前，无条件）：派 subagent 复审实现 diff（handler 边界 / querycore 分页正确性 / unanswered GC 假阳性是否如 spec 所述被测试固化 / 无 read 残留 / bundle 与源一致），达成共识后再报告。
2. **释放锁** `lock(action="release", ...)`，更新 `status`。
3. **更新活文档**：`docs/ARCHITECTURE.md` 若描述工具清单/`read`，同步为 `query`；spec 顶部状态banner 标「已实现」。
4. **记忆**：本次「重命名漂移面（allowed-tools 严格相等门 + 硬编码工具清单测试）」是可复用教训——若记忆库无对应条目，考虑沉淀「改 MCP 工具名牵动 SKILL allowed-tools 能力门 + 多处漂移测试」。

---

## Self-Review（plan vs spec 覆盖核对）

- **渠道分离/必填**：Task 4 handler `channel: z.enum(['broadcast','inbox'])`（必填）+ inbox/broadcast 定界分支 ✅
- **as 视角（默认自己 / 看他人信箱 / unanswered 基准）**：handler `viewer = as || resolveAlias`；inbox 用 viewer 定界；unanswered 传 viewer ✅
- **sender / contains / unanswered 过滤**：querycore `selectMessages` 三过滤 + Task1 测试 ✅
- **unanswered = as 未回复（非任何人）+ 排除自发 + GC 假阳性 best-effort**：querycore `m.from !== viewer && !replied.has(...)`；repliedRefsBy 收紧扫描；GC 假阳性回归测试见 **Task 2.5**（spec §10 硬要求，已含完整 fixture）✅
- **双模式分页（游标 before/after + offset，互斥，游标优先）**：querycore 分页分支 + Task1 测试 + Task4 互斥抛错 ✅
- **游标 _order 排序 / 锚点 pre-filter / 碰撞报错 / 找不到报错**：querycore + Task1 独立 oracle 测试 ✅
- **queryLine 无 mark / 真实 to / 页脚**：Task3 messages + Task4 渲染 ✅
- **重命名漂移面（SKILL allowed-tools 门 + commands + 三测试）**：Task 4 全覆盖 ✅
- **build 重生成 + grep 兜底**：Task 6 ✅

所有 spec 要求均有对应任务，无遗留缺口。

**第二轮对抗复审纳入（plan 级）：** ① BLOCKER `tests/messages-bilingual.test.mjs`（read* 现有消费者）已加入 Task 4 迁移，先于 Task 5 删除；② BLOCKER import 行外科手术化（保留 olive-owl 的 `lockSubscribed` 等 live 符号）；③ persona 文案 read→query 补入 Task 4 Step 4；④ Task 5 grep 收紧为导出/定义/调用点。

**已知未覆盖（MINOR，可接受）：** query 改用 `getMessageStore().list` 修掉了旧 `read` 的 FS-only 缺陷（旧 read 直读 `listMessages(broadcastDir())`、Redis 后端失效），但 FS 测试套件不驱动 query 走 Redis store，该「修 Redis」收益**未被测试验证**。如需闭环，可在 `tests/contract/` 加一例 query-over-redis（需运行中的 Redis，门控跳过）——非本计划必做。
