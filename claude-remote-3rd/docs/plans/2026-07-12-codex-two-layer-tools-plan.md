# codex 工具两层化 + 双层 ring filter 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 codex-subagent 的 10 个平级 `codex_*` 工具重构为「低层 `ll_*` 原语(全参数面)+ 高层裸名 `spawn`/`await`(精简)」两层,移除 `distill` 概念、泛化 `await`,并引入双层 ring filter(入口 ingest / 出口 consume)+ 富内容类别归一化。

**Architecture:** 单 MCP server 单进程,`McpCodexManager` 内存态进程内共享。归一化层(events.mjs)给每个事件打稳定 `category` 标签;handle 的 ring buffer 按 category 双层过滤;manager 的 await 泛化为「等任意 turn 出结论」;tools.mjs 分两层注册。改动落在 **broker 源**,`sync-core.mjs` 再生成 plugin vendored 拷贝。

**Tech Stack:** Node/Bun ESM(`.mjs`),零 sdk/zod 的核心 + shell 注入;MCP SDK(server 层);broker `test-selfcheck.mjs` 分层自检 + `scenarios/*.mjs` 契约/billed E2E。

**Spec:** [claude-remote-3rd/docs/spec/2026-07-12-codex-two-layer-tools.md](../spec/2026-07-12-codex-two-layer-tools.md)

## Global Constraints

- **源在 broker,不改 vendored 拷贝**:所有代码改动落 `claude-remote-3rd/codex-broker/src/{codex,mcp}/*.mjs`;**绝不**直接编辑 `plugins/codex-subagent/{codex,mcp}/*.mjs`(它们由 sync-core 覆盖生成)。每个 Phase 收尾跑 `cd plugins/codex-subagent && bun scripts/sync-core.mjs` 再生成。
- **核心文件保持 sdk/zod-free**:`events.mjs`/`handle.mjs`/`manager.mjs`/`tools.mjs`/`_build-server.mjs` 只 import `node:` 与相对模块(vendorable 前提)。
- **强制核心类别永不被 filter 排除**:`message` / `gate` / `error` 在入口/出口两层都无条件通过。
- **单一 `category` 分类维度**:禁止给富类别新增 `EVENT.*` kind;分类真源是事件上的 `category` 字段。
- **共享 worktree 提交纪律**:精确 pathspec,`git add -- <paths>`,禁 `git add -A`/`-am`;提交前 `git diff --cached --name-status` 验暂存集。
- **grep 用 `rg -uu` 或 `grep -a`**:本仓库 `grep` 是 ugrep -I 包装,跳过含 NUL 的文件(manager.mjs 有 `\0`)。
- **工具总数 10 → 11**(9 个 `ll_*` + `spawn` + `await`);所有「exactly N tools」断言更新为 11。
- **TDD**:每个行为单元先写失败测试,再实现,再验证通过,再提交。

---

## 文件结构

**改动的 broker 源文件:**
- `src/codex/events.mjs` — 归一化拓宽:item.type → category 标签 + 结构化 payload 提取(Phase 1)
- `src/mcp/handle.mjs` — 累积器泛化、distillTurn 移除、双层 ring filter、raceTurnCompletion 防丢边(Phase 2-4)
- `src/mcp/manager.mjs` — await 泛化、spawn busy 简化、reap-persist provenance、filter 参数透传(Phase 4)
- `src/mcp/tools.mjs` — 两层工具定义(`ll_*` + `spawn`/`await`)、内联 receipt/错误串改名(Phase 5)
- `src/mcp/_build-server.mjs` — instructions 串改名(Phase 5)

**测试文件(broker):**
- `test-selfcheck.mjs` — 工具名单 + 计数断言(Phase 5)
- `scenarios/*.mjs` — 契约测试(各 Phase 就近加/改)

**改名 sweep 波及(Phase 6,非源码):** `plugin.json`、`marketplace.json`、活文档、两个 test-selfcheck、scenarios 断言。

---

## Phase 1 — 归一化拓宽 + category 维度(events.mjs)

**目标:** `normalizeNotification` 给每个事件产出稳定 `category` 标签,并把 reasoning/command/file-change/mcp-tool/plan 的 `item/completed` 从「塌成 EVENT.ITEM 被丢」改为「携结构化 payload 的分类事件」。delta 明确丢弃。此 Phase 不碰 ring/tools,纯归一化层,单元可测。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/codex/events.mjs`
- Test: `claude-remote-3rd/codex-broker/scenarios/events-category-contract.mjs`(新建)

**Interfaces:**
- Produces:
  - `EVENT.ITEM` 事件新增字段 `category: string`(`"reasoning"|"command"|"file-change"|"mcp-tool"|"plan"`)与 `payload: object`(提取后的结构化字段)。
  - `categoryFor(event): string` — 纯函数,把一个 normalized event 映射到稳定 category(`message`/`error`/`lifecycle`/富类别)。供 handle 的 filter 复用(Phase 3 Consumes)。
  - 类别常量 `CATEGORY = { MESSAGE, ERROR, GATE, LIFECYCLE, REASONING, COMMAND, FILE_CHANGE, MCP_TOOL, PLAN }`。

- [ ] **Step 1: 写失败测试 — 富 item.type 映射到 category + payload**

新建 `claude-remote-3rd/codex-broker/scenarios/events-category-contract.mjs`:

```javascript
// events-category-contract.mjs — normalizeNotification 富类别归一化 + category 维度契约
import assert from "node:assert";
import { normalizeNotification, categoryFor, CATEGORY, EVENT } from "../src/codex/events.mjs";

// reasoning: summary/content 数组(ThreadItem.ts:无 reasoning_text)
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "reasoning", summary: ["s1"], content: ["c1", "c2"] } }
  });
  assert.equal(e.kind, EVENT.ITEM);
  assert.equal(e.category, CATEGORY.REASONING);
  assert.deepEqual(e.payload.summary, ["s1"]);
  assert.deepEqual(e.payload.content, ["c1", "c2"]);
}
// command: command 串 + status/exitCode
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "commandExecution", command: "ls -la", cwd: "/tmp", status: "completed", exitCode: 0 } }
  });
  assert.equal(e.category, CATEGORY.COMMAND);
  assert.equal(e.payload.command, "ls -la");
  assert.equal(e.payload.exitCode, 0);
}
// file-change: 路径在 changes[].path(无顶层 path)
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "fileChange", changes: [{ path: "a.txt", kind: "modify", diff: "..." }] } }
  });
  assert.equal(e.category, CATEGORY.FILE_CHANGE);
  assert.deepEqual(e.payload.changes.map((c) => c.path), ["a.txt"]);
}
// mcp-tool
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "mcpToolCall", server: "s", tool: "t", arguments: {}, result: "ok" } }
  });
  assert.equal(e.category, CATEGORY.MCP_TOOL);
  assert.equal(e.payload.tool, "t");
}
// plan
{
  const e = normalizeNotification({
    method: "item/completed",
    params: { item: { type: "plan", id: "p1", text: "do x" } }
  });
  assert.equal(e.category, CATEGORY.PLAN);
  assert.equal(e.payload.text, "do x");
}
// agentMessage 仍是 MESSAGE(强制核心),categoryFor → message
{
  const e = normalizeNotification({ method: "item/completed", params: { item: { type: "agentMessage", text: "hi" } } });
  assert.equal(e.kind, EVENT.MESSAGE);
  assert.equal(categoryFor(e), CATEGORY.MESSAGE);
}
// delta 丢弃:归一化产 MESSAGE_DELTA(非 ITEM),category 为 null(不入 ring 由 handle 判)
{
  const e = normalizeNotification({ method: "item/agentMessage/delta", params: { delta: "x" } });
  assert.equal(e.kind, EVENT.MESSAGE_DELTA);
}
// lifecycle: turn-completed → categoryFor lifecycle
{
  const e = normalizeNotification({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
  assert.equal(categoryFor(e), CATEGORY.LIFECYCLE);
}
console.log("events-category-contract: OK");
```

- [ ] **Step 2: 跑测试验证失败**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/events-category-contract.mjs`
Expected: FAIL — `categoryFor` / `CATEGORY` is not exported(未定义)。

- [ ] **Step 3: 实现 — 加 CATEGORY 常量 + 富类别归一化**

在 `src/codex/events.mjs` 的 `EVENT` 定义后加:

```javascript
/** 稳定内容类别标签(单一分类维度;filter 按此判定,不新增 EVENT kind)。 */
export const CATEGORY = Object.freeze({
  MESSAGE: "message",       // 强制核心
  ERROR: "error",           // 强制核心
  GATE: "gate",             // 强制核心(走 gate map,不经 ring)
  LIFECYCLE: "lifecycle",   // turn/token/compacted
  REASONING: "reasoning",
  COMMAND: "command",
  FILE_CHANGE: "file-change",
  MCP_TOOL: "mcp-tool",
  PLAN: "plan"
});

/** item.type(camelCase, ThreadItem.ts) → CATEGORY。 */
const ITEM_TYPE_CATEGORY = Object.freeze({
  reasoning: CATEGORY.REASONING,
  commandExecution: CATEGORY.COMMAND,
  fileChange: CATEGORY.FILE_CHANGE,
  mcpToolCall: CATEGORY.MCP_TOOL,
  plan: CATEGORY.PLAN
});
```

把 `normalizeNotification` 的 `ITEM_COMPLETED` 分支(现状 events.mjs:57-69)改为:

```javascript
    case NOTIFY.ITEM_COMPLETED: {
      const item = params.item ?? {};
      if (item.type === "agentMessage") {
        return { kind: EVENT.MESSAGE, text: extractText(item) };
      }
      if (item.type === "contextCompaction") {
        return { kind: EVENT.COMPACTED, threadId: params.threadId ?? null };
      }
      const category = ITEM_TYPE_CATEGORY[item.type] ?? null;
      return { kind: EVENT.ITEM, itemType: item.type ?? null, category, payload: extractItemPayload(item), item };
    }
```

`ITEM_STARTED` 分支(events.mjs:70-73)同样带 `category`(started 也可能被纳入,统一携带):

```javascript
    case NOTIFY.ITEM_STARTED: {
      const item = params.item ?? {};
      const category = ITEM_TYPE_CATEGORY[item.type] ?? null;
      return { kind: EVENT.ITEM, itemType: item.type ?? null, category, payload: extractItemPayload(item), item };
    }
```

文件末尾(`extractText` 旁)加提取器 + `categoryFor`:

```javascript
/** 按 item.type 提取结构化 payload(据 v2/ThreadItem.ts 实际字段)。 */
function extractItemPayload(item) {
  switch (item.type) {
    case "reasoning":
      return { summary: Array.isArray(item.summary) ? item.summary : [], content: Array.isArray(item.content) ? item.content : [] };
    case "commandExecution":
      return { command: item.command ?? "", cwd: item.cwd ?? null, status: item.status ?? null, exitCode: item.exitCode ?? null, aggregatedOutput: item.aggregatedOutput ?? null, durationMs: item.durationMs ?? null };
    case "fileChange":
      return { changes: Array.isArray(item.changes) ? item.changes.map((c) => ({ path: c.path, kind: c.kind, diff: c.diff })) : [] };
    case "mcpToolCall":
      return { server: item.server ?? null, tool: item.tool ?? null, arguments: item.arguments ?? null, result: item.result ?? null, error: item.error ?? null, durationMs: item.durationMs ?? null };
    case "plan":
      return { id: item.id ?? null, text: item.text ?? "" };
    default:
      return {};
  }
}

/** 把一个 normalized event 映射到稳定 CATEGORY(强制核心 / lifecycle / 富类别)。 */
export function categoryFor(event) {
  switch (event.kind) {
    case EVENT.MESSAGE:
      return CATEGORY.MESSAGE;
    case EVENT.ERROR:
      return CATEGORY.ERROR;
    case EVENT.REQUIRES_ACTION:
      return CATEGORY.GATE;
    case EVENT.TURN_STARTED:
    case EVENT.TURN_COMPLETED:
    case EVENT.TOKEN_USAGE:
    case EVENT.COMPACTED:
      return CATEGORY.LIFECYCLE;
    case EVENT.ITEM:
      return event.category ?? null;
    default:
      return null;
  }
}
```

- [ ] **Step 4: 跑测试验证通过**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/events-category-contract.mjs`
Expected: `events-category-contract: OK`

- [ ] **Step 5: 再生成 vendored + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/codex/events.mjs claude-remote-3rd/codex-broker/scenarios/events-category-contract.mjs plugins/codex-subagent/codex/events.mjs
git diff --cached --name-status
git commit -m "feat(codex): normalize rich item.type to category + structured payload"
```

---

## Phase 2 — 累积器泛化 + distillTurn 移除(handle.mjs)

**目标:** 拆解 `distillTurn` 三重开关(spec §5.1):累积器无条件累积 + 复位迁至 `TURN_STARTED`;spawn-owned turn 的 nudge 抑制换名保留(防双推);删折叠门。此 Phase 使 `await` 对任意 turn 都有非空累积器基础(Phase 4 泛化谓词依赖它)。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/mcp/handle.mjs`
- Modify: `claude-remote-3rd/codex-broker/src/mcp/manager.mjs`(spawn 的 arm 路径改置 `suppressNudge`)
- Test: `claude-remote-3rd/codex-broker/scenarios/accumulator-generalized-contract.mjs`(新建)

**Interfaces:**
- Consumes: `categoryFor`(Phase 1)。
- Produces:
  - `handle.suppressNudge: boolean`(per-turn;取代 `distilledCompletion && suppressCompletionNudge` 的信号)。
  - 累积器每 turn 在 `TURN_STARTED` 复位;`liveAccumulator` 对所有 turn 无条件累积。
  - `armDistillTurn` 删除;spawn 通过置 `handle.suppressNudge = true` + 记录 turnId 达成同效。

- [ ] **Step 1: 写失败测试 — raw turn 累积器非空 + spawn 不双推**

新建 `scenarios/accumulator-generalized-contract.mjs`:

```javascript
// accumulator-generalized-contract.mjs — 累积器泛化 + distillTurn 移除后的行为
import assert from "node:assert";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { EVENT } from "../src/codex/events.mjs";

// 造一个最小 fake session(只需 activeTurnId + onEvent 转发)
function fakeSession() {
  const listeners = new Set();
  return {
    threadId: "th1", activeTurnId: null,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(e) { for (const fn of listeners) fn(e); },
    inject: async () => "turn1",
    pinGate() {}
  };
}

// (A) raw turn(无 arm)完成后 snapshot.text 非空
{
  const s = fakeSession();
  const h = new McpCodexHandle(s, { handleId: "c1" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  s.activeTurnId = "t1";
  h._onEvent({ kind: EVENT.MESSAGE, text: "hello from raw" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  const snap = h.snapshotOrPartial();
  assert.equal(snap.text, "hello from raw", "raw turn 累积器必须被喂(复位迁 TURN_STARTED、无折叠门)");
}

// (B) TURN_STARTED 复位:上一轮内容不泄漏到下一轮
{
  const s = fakeSession();
  const h = new McpCodexHandle(s, { handleId: "c2" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  h._onEvent({ kind: EVENT.MESSAGE, text: "turn1 msg" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t2" });
  h._onEvent({ kind: EVENT.MESSAGE, text: "turn2 msg" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t2" });
  assert.equal(h.snapshotOrPartial().text, "turn2 msg", "累积器每轮在 TURN_STARTED 复位");
}

// (C) 防双推:suppressNudge=true 的 turn 完成不发通用 nudge
{
  const s = fakeSession();
  const nudges = [];
  const h = new McpCodexHandle(s, { handleId: "c3", emitPush: true, pushFn: (p) => nudges.push(p) });
  h.suppressNudge = true; // spawn 会置位
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  assert.equal(nudges.filter((n) => n.reason === "turn-completed").length, 0, "suppressNudge turn 不发通用 nudge(rich 帧由 manager 发)");
}

// (D) 非 suppress 的 raw turn 仍发 nudge
{
  const s = fakeSession();
  const nudges = [];
  const h = new McpCodexHandle(s, { handleId: "c4", emitPush: true, pushFn: (p) => nudges.push(p) });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  h._onEvent({ kind: EVENT.TURN_COMPLETED, turnId: "t1" });
  assert.equal(nudges.filter((n) => n.reason === "turn-completed").length, 1, "raw turn 照常 nudge");
}
console.log("accumulator-generalized-contract: OK");
```

- [ ] **Step 2: 跑测试验证失败**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/accumulator-generalized-contract.mjs`
Expected: FAIL —(A)snapshot.text 为空(现状 raw turn 不 arm,折叠门挡住累积)。

- [ ] **Step 3: 实现 — handle.mjs 拆三重开关**

在 `src/mcp/handle.mjs`:

1. 构造器加 `this.suppressNudge = false;` 与 `this.backgroundTurn = false;`(与其它 per-turn 标记同处初始化,现状 handle.mjs:122 附近)。
2. `_onEvent` 的 `TURN_STARTED` 分支(现状 handle.mjs:330-333)加累积器复位:

```javascript
    if (event.kind === EVENT.TURN_STARTED) {
      this.turnStartedAt = this._now();
      this._turnStalledFlag = false;
      this._pushedGateKeys.clear();
      // 累积器每 turn 复位(取代旧 armDistillTurn 的复位职责)
      this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: event.turnId ?? null };
    } else if (event.kind === EVENT.TURN_COMPLETED) {
```

3. 删除折叠门(现状 handle.mjs:342 的 `distilledCompletion` const 与 348-353 的 `if (this.distillTurn)` 块),改为**无条件累积**:

```javascript
    // 无条件累积(所有 turn):喂 await 的结论快照。复位在 TURN_STARTED。
    if (event.kind === EVENT.MESSAGE) this.liveAccumulator.messages.push(event.text ?? "");
    else if (event.kind === EVENT.ERROR) this.liveAccumulator.errors.push(event.message ?? "codex error");
    else if (event.kind === EVENT.TOKEN_USAGE) this.liveAccumulator.tokens = { total: event.total ?? null, context_window: event.contextWindow ?? null };
    else if (event.kind === EVENT.TURN_COMPLETED) this.finalizeDistillTurn();
```

4. turn-completed nudge 抑制(现状 handle.mjs:365-367)改用 `suppressNudge`,并复位两个 per-turn 标记:

```javascript
    if (event.kind === EVENT.TURN_COMPLETED && this.emitPush && !this.suppressNudge) {
      this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "turn-completed" });
    }
    // per-turn 标记完成后复位(下一 raw turn 恢复 nudge、非后台)
    if (event.kind === EVENT.TURN_COMPLETED) { this.suppressNudge = false; this.backgroundTurn = false; }
```

> ⚠️ M2(spec §4.2):此 nudge 块与标记复位现状在 `_push` 之后。Phase 3 加入口 gate(在 `_push` 前、可能早 return)后,**必须确保此 nudge 块仍在入口 gate 早 return 之前执行**——否则 ingest 排除 lifecycle 时 TURN_COMPLETED 被 gate 拒→nudge 不发、标记不复位。见 Phase 3 Step 3 的顺序约束。

5. **移除 distillTurn 的 load-bearing 替代(不是简单删引用)**:
   - 删 `armDistillTurn` 方法(现状 handle.mjs:225-228)。
   - `finalizeDistillTurn`(现状 236-245)保留,去掉末尾 `this.distillTurn = false;`。
   - 删构造器 `this.distillTurn` 初始化。
   - **watchdog tier-2 豁免(现状 handle.mjs:533)**:`inFlightExempt = this.distillTurn || this.gatedPinned` → 改为 `inFlightExempt = this.backgroundTurn || this.gatedPinned`(否则无人照看的 billed spawn 长 turn 被 runaway interrupt 误杀)。
   - **interrupt() 定型(现状 handle.mjs:497-500)**:`if (this.distillTurn) { this.finalizeDistillTurn(); this.completedAt = this._now(); }` → 改为**无条件**对任意在飞 turn 定型:`if (this.session.activeTurnId != null) { this.finalizeDistillTurn(); this.completedAt = this._now(); }`(累积器已泛化,任意在飞 turn 都该定型 partial;reclaim-contract AC15 测此)。

- [ ] **Step 4: 实现 — manager.mjs spawn 置 suppressNudge + backgroundTurn**

在 `src/mcp/manager.mjs` 的 `spawn`(现状 manager.mjs:730-733),把 `handle.suppressCompletionNudge = true; ... handle.armDistillTurn(turnId);` 替换为:

```javascript
    handle.suppressNudge = true;    // 本 turn 通用 nudge 抑制(rich 完成帧替代)
    handle.backgroundTurn = true;   // 承接 watchdog tier-2 豁免(SEAM-5)
    const turnId = await session.inject(prompt);
    handle._spawnTurnId = turnId;    // reap-persist provenance(Phase 4 Step 5)
```

busy 判别(现状 manager.mjs:717 `activeTurnId != null || distillTurn`)简化:

```javascript
      if (handle.session.activeTurnId != null) {
```

> 同时全量把 `suppressCompletionNudge` 改名 `suppressNudge`(现状 handle.mjs:122、manager.mjs:730);`reclaim-contract.mjs` 有相关引用,随 Phase 2b 迁移(见下)。

- [ ] **Step 5: 跑新测试验证通过(既有 distill 测试此刻会崩——Phase 2b 重写)**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/accumulator-generalized-contract.mjs`
Expected: `accumulator-generalized-contract: OK`

> ⚠️ **不要**在此跑 `spawn-accumulator-contract` / `await-contract` / `spawn-async-contract` / `gate-yield-contract` / `reclaim-contract` / `mcp-handle-contract` —— 它们硬依赖已删的 `armDistillTurn`/`distillTurn`,现在会 `TypeError` 崩。**Phase 2b 专门重写它们**,重写后才纳入回归。本 Phase 只验新 contract。

- [ ] **Step 6: 再生成 + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/accumulator-generalized-contract.mjs plugins/codex-subagent/mcp/handle.mjs plugins/codex-subagent/mcp/manager.mjs
git diff --cached --name-status
git commit -m "refactor(codex): generalize accumulator, remove distillTurn triple-switch (anti double-push)"
```

---

## Phase 2b — await 泛化 + 6 个既有测试迁移(消除跨阶段红)

**目标:** 把 await 泛化(谓词认 `activeTurnId` + raceTurnCompletion 防丢边)与 6 个受损 scenario 的重写**放在一起**,使本 Phase 收尾时**所有既有 test-selfcheck scenario 全绿**——Phase 2 删了 `armDistillTurn`/`distillTurn` 后它们会硬崩(`TypeError`),必须在此承接,不能拖到 Phase 4。await 泛化前移到此(原计划在 Phase 4)是因为重写后的 await-contract 依赖泛化谓词才能绿。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/mcp/manager.mjs`(await 泛化谓词)
- Modify: `claude-remote-3rd/codex-broker/src/mcp/handle.mjs`(raceTurnCompletion 防丢边)
- Rewrite: `scenarios/{await-contract,spawn-accumulator-contract,spawn-async-contract,gate-yield-contract,reclaim-contract,mcp-handle-contract}.mjs`

**Interfaces:**
- Consumes: `backgroundTurn`/`suppressNudge`/复位后累积器/无条件累积(Phase 2)。
- Produces: `manager.await` 认 `activeTurnId`;`raceTurnCompletion` 注册后立即复检 `activeTurnId==null`。

- [ ] **Step 1: 实现 await 泛化谓词(manager.await)**

在 `src/mcp/manager.mjs` 的 `await`(现状 805-837),把 `if (!handle.distillTurn)` 谓词改为基于活跃 turn:

```javascript
    // idle(无活跃 turn)-> 立即:有 finalized snapshot 返之,否则 idle
    if (handle.session.activeTurnId == null) {
      const snap = handle.lastFinalizedSnapshot;
      if (snap) {
        handle.collected = true;
        return { status: snap.errors?.length ? "completed-with-errors" : "completed", ...snap, handle: handleId };
      }
      return { status: "idle", handle: handleId };
    }
    if (handle.openGate) return { status: "gated", ...handle.openGate, handle: handleId };
    const ms = Number.isFinite(attachTimeoutMs) && attachTimeoutMs > 0 ? Math.floor(attachTimeoutMs) : 30_000;
    const done = await handle.raceTurnCompletion(ms);
    // ... 其余 completed/gated/running 分支不变 ...
```

- [ ] **Step 2: 实现 raceTurnCompletion 防丢边(handle.mjs)**

在 `raceTurnCompletion`(现状 256-284)的 `this._distillRaces.add(race);` 之后:

```javascript
      this._distillRaces.add(race);
      // 防丢边(spec §5.2):只认 activeTurnId==null,绝不加 `|| lastFinalizedSnapshot`(跨 turn 存活会误返陈旧结论,M1)
      if (this.session.activeTurnId == null) { finish("completed"); return; }
      if (this.openGate) finish("gated");
```

- [ ] **Step 3: 重写 6 个 scenario(逐条按下表迁移映射)**

**通用替换规则:**
- `handle.armDistillTurn("tN")` 且后续会 `emit(turnStarted("tN"))` → **删 arm 行**(复位由 TURN_STARTED 承接)。
- `handle.armDistillTurn("tN")` 语义是「后台/spawn turn」 → 换 `handle.backgroundTurn = true`。
- `assert(handle.distillTurn===true)` → `handle.backgroundTurn===true`(后台在飞)或 `handle.session.activeTurnId!=null`(泛指在飞)。
- `assert(handle.distillTurn===false)` → `handle.backgroundTurn===false`。

**a) `await-contract.mjs`(含契约反转,spec §7.3):**
- L62 helper `armDistillTurn` → 删(留 emit turnStarted→message→completed)。
- **L96-104 AC5b(raw 在飞+旧快照)契约反转**:旧「立即回旧快照 <100ms」不成立。改:短 `attach_timeout` 断言窗口耗尽返 `running`,或窗口内 emit `turnCompleted` 断言新 raw turn 的 `completed`。L99 `distillTurn===false`→`backgroundTurn===false`。
- **L108-114 AC5b(raw 在飞+无快照)契约反转**:旧「立即 idle」不成立(有 activeTurnId 即 race)。改短 timeout 断言 `running`。
- L120/136/162 `armDistillTurn("tN")` → 删(保留 turnStarted,置 activeTurnId 供 race)。
- L148-149 gated 分支:删 arm,但**必须让 activeTurnId!=null**(否则先命中 idle 分支)——改 `await handle.send(...)` 置 activeTurnId 再设 openGate。
- L177 AC10 连接死 → 删 arm(累积无条件,turnStarted+message 即喂累积器;connectionDead 回 snapshotOrPartial)。
- L199 `distillTurn===false` → `backgroundTurn===false`。
- **新增覆盖**:await 阻塞等 raw turn(§5.2 防丢边:TURN_COMPLETED 恰在监听注册前触发时立即返 completed)。

**b) `spawn-accumulator-contract.mjs`(含契约反转):**
- L43 `armDistillTurn("t1")` → 删(L46 turnStarted 承接复位)。
- L44 `assert(distillTurn===true)` → 移到 turnStarted 后断言复位语义:`liveAccumulator.from_turn==="t1" && liveAccumulator.messages.length===0`。
- L55 `assert(distillTurn===false)` → `handle.session.activeTurnId==null`(或删,L51 snapshot finalized 已覆盖)。
- L63 `armDistillTurn("t2")` → 删(L64 turnStarted 承接)。
- L68 `assert(distillTurn===true)` → `handle.session.activeTurnId==="t2"`。
- **L79 契约反转**:旧「raw turn 不改 distilled 快照」删除。改断言 `lastFinalizedSnapshot.text==="raw-chatter" && from_turn==="t3-raw"`(raw 也 finalize)。
- L84 `armDistillTurn("t4")` → 删(L85 turnStarted 承接;error 无条件折入)。

**c) `spawn-async-contract.mjs`:**
- L73 `assert(distillTurn===true)` → `handle.backgroundTurn===true`。
- L96 `... && distillTurn===false` → `handle.session.activeTurnId==null && handle.backgroundTurn===false`。
- L122 `mgr.poll().filter(kind==="message")` → **无需改**(message 强制核心,出口默认放行)。

**d) `gate-yield-contract.mjs`:**
- L92 `armDistillTurn("t1")` → `handle.backgroundTurn = true`(与 L115 raw gated turn 对照)。
- L125 `assert(distillTurn===false && gatedPinned===true)` → `backgroundTurn===false && gatedPinned===true`(证 tier-0 独立 load-bearing)。
- L135 `armDistillTurn("t2")` → 删(L137 turnStarted 承接)。
- L162 `assert(distillTurn===false)` → `backgroundTurn===false`。
- L169 `armDistillTurn("t4")` → 删(L171 turnStarted 承接)。

**e) `reclaim-contract.mjs`:**
- L133 `assert(distillTurn===true)` → `backgroundTurn===true`。
- L135 `assert(distillTurn===false)` → `backgroundTurn===false`(interrupt 定型后清)。
- L180 注释 `suppressCompletionNudge` → `suppressNudge`。
- L188-194 frame 断言**不变**(查 frame 文本,不摸字段名)——但它们**现在正是 suppressNudge per-turn 复位的回归测试**(依赖后台 turn 完成后清 suppressNudge,否则 L194 raw turn 被误抑制)。

**f) `mcp-handle-contract.mjs`:**
- L326 注释 `distillTurn` → `backgroundTurn`。
- L335 `armDistillTurn("turn_1")` → `handle.backgroundTurn = true`(W9b tier-2 豁免)。
- 其余 `poll()` 断言**全部无需改**(只碰 message/gate 核心 + dropped/near-cap 内部 notice;watchdog 系列直读 `handle.buffer` 绕过出口 filter)。已核实零处需 `poll(["lifecycle"])`。

- [ ] **Step 4: 跑全部 6 个重写测试 + 新 contract 全绿**

Run:
```bash
cd claude-remote-3rd/codex-broker
for f in await-contract spawn-accumulator-contract spawn-async-contract gate-yield-contract reclaim-contract mcp-handle-contract accumulator-generalized-contract; do node scenarios/$f.mjs || echo "FAIL: $f"; done
```
Expected: 全部 OK,无 FAIL。

- [ ] **Step 5: 再生成 + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/scenarios/await-contract.mjs claude-remote-3rd/codex-broker/scenarios/spawn-accumulator-contract.mjs claude-remote-3rd/codex-broker/scenarios/spawn-async-contract.mjs claude-remote-3rd/codex-broker/scenarios/gate-yield-contract.mjs claude-remote-3rd/codex-broker/scenarios/reclaim-contract.mjs claude-remote-3rd/codex-broker/scenarios/mcp-handle-contract.mjs plugins/codex-subagent/mcp/manager.mjs plugins/codex-subagent/mcp/handle.mjs
git diff --cached --name-status
git commit -m "test(codex): generalize await + migrate 6 scenarios off distillTurn (backgroundTurn model)"
```

---

## Phase 3 — 双层 ring filter(handle.mjs)

**目标:** 入口 `ingest_categories`(顺序不变量:只 gate `_push`,排在 gate/lifecycle/累积器之后)、出口 `categories` 裁剪、`push_categories` 独立推送轴。强制核心两层恒通过。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/mcp/handle.mjs`
- Test: `claude-remote-3rd/codex-broker/scenarios/ring-filter-contract.mjs`(新建)

**Interfaces:**
- Consumes: `categoryFor`、`CATEGORY`(Phase 1);`suppressNudge`、复位后的累积器(Phase 2)。
- Produces:
  - 构造器新增 `ingestCategories: Set<string>|null`(null=全收)、`pushCategories: Set<string>`(默认空)。
  - `handle.poll(categories)` 与 ring 事件携 `category` 字段。
  - `_push` 前的入口 gate:`_ingestAllows(category)`。
  - 出口 gate:`poll(categories)` 用 `_consumeAllows(category, requested)`。

- [ ] **Step 1: 写失败测试 — 双层 filter + 强制核心 + 顺序不变量**

新建 `scenarios/ring-filter-contract.mjs`:

```javascript
import assert from "node:assert";
import { McpCodexHandle } from "../src/mcp/handle.mjs";
import { EVENT, CATEGORY } from "../src/codex/events.mjs";

function fakeSession() {
  return { threadId: "th1", activeTurnId: null, onEvent: () => () => {}, pinGate() {} };
}
function reasoningItem(text) {
  return { kind: EVENT.ITEM, itemType: "reasoning", category: CATEGORY.REASONING, payload: { summary: [], content: [text] } };
}

// (A) 入口默认全收:reasoning 进 ring,出口默认 [] 不读出
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c1" });
  h._onEvent(reasoningItem("thinking..."));
  h._onEvent({ kind: EVENT.MESSAGE, text: "answer" });
  const def = h.poll(); // 默认 categories=[]
  assert.ok(def.some((e) => e.kind === EVENT.MESSAGE), "message 强制读出");
  assert.ok(!def.some((e) => e.category === CATEGORY.REASONING), "reasoning 默认不读出");
}
// (B) 出口开 reasoning 能读到(证明它在 ring 里)
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c2" });
  h._onEvent(reasoningItem("thinking..."));
  const out = h.poll(["reasoning"]);
  assert.ok(out.some((e) => e.category === CATEGORY.REASONING), "开 reasoning 出口即可读");
}
// (C) 入口关 reasoning:永不入 ring,出口开也读不到
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c3", ingestCategories: [CATEGORY.MESSAGE] }); // 只收强制核心
  h._onEvent(reasoningItem("thinking..."));
  const out = h.poll(["reasoning"]);
  assert.ok(!out.some((e) => e.category === CATEGORY.REASONING), "入口未纳入则永不可读");
}
// (D) 顺序不变量:入口关 lifecycle 时 turnStartedAt 仍更新
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c4", ingestCategories: [CATEGORY.MESSAGE] });
  h._onEvent({ kind: EVENT.TURN_STARTED, turnId: "t1" });
  assert.notEqual(h.turnStartedAt, null, "入口 filter 不得影响 turnStartedAt(watchdog 计时)");
}
// (E) error 强制:入口只收 message 也能读到 error
{
  const h = new McpCodexHandle(fakeSession(), { handleId: "c5", ingestCategories: [CATEGORY.MESSAGE] });
  h._onEvent({ kind: EVENT.ERROR, message: "boom" });
  assert.ok(h.poll([]).some((e) => e.kind === EVENT.ERROR), "error 强制核心恒通过");
}
console.log("ring-filter-contract: OK");
```

- [ ] **Step 2: 跑测试验证失败**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/ring-filter-contract.mjs`
Expected: FAIL — `poll` 不接受 categories 参数 / 构造器无 `ingestCategories`。

- [ ] **Step 3: 实现 — 入口 gate + category 携带**

在 `src/mcp/handle.mjs`:

1. 构造器解构新增参数并存为 Set:

```javascript
    this.ingestCategories = ingestCategories == null ? null : new Set(ingestCategories); // null = 全收
    this.pushCategories = new Set(pushCategories ?? []); // 默认空 = 类别不推
```

2. 引入强制核心集合与 gate 函数(文件顶部 import `categoryFor, CATEGORY`;加常量):

```javascript
import { EVENT, CATEGORY, categoryFor } from "../codex/events.mjs";
const FORCED = new Set([CATEGORY.MESSAGE, CATEGORY.ERROR, CATEGORY.GATE]);
```

3. `_push` 前加入口 gate。**这是整个改动最易错的接缝(复审 MAJOR-3)——必须严格按下面的最终顺序改写 `_onEvent` 尾段**,不能凭直觉挪。现状 `_onEvent` 尾段(handle.mjs:355 起)的四个动作有严格依赖:

**最终顺序(从 lifecycle 追踪之后到函数结尾):**

```javascript
    // ① 无条件累积 + finalize(Phase 2,喂 await;在 TURN_STARTED 复位之后)
    if (event.kind === EVENT.MESSAGE) this.liveAccumulator.messages.push(event.text ?? "");
    else if (event.kind === EVENT.ERROR) this.liveAccumulator.errors.push(event.message ?? "codex error");
    else if (event.kind === EVENT.TOKEN_USAGE) this.liveAccumulator.tokens = { total: event.total ?? null, context_window: event.contextWindow ?? null };
    else if (event.kind === EVENT.TURN_COMPLETED) this.finalizeDistillTurn(); // 内部名保留(去distill化重命名是可选项,见 Phase 6 m2)

    // ② turn-completed nudge 发射 + per-turn 标记复位(Phase 2 Step 3 item 4)
    //    ⚠️ 必须在入口 gate 早 return 之前——TURN_COMPLETED 不依赖 _push/seq(M2)
    if (event.kind === EVENT.TURN_COMPLETED && this.emitPush && !this.suppressNudge) {
      this._emitNudge({ handle: this.handleId, thread_id: this.threadId, reason: "turn-completed" });
    }
    if (event.kind === EVENT.TURN_COMPLETED) { this.suppressNudge = false; this.backgroundTurn = false; }

    // ③ 入口 gate:决定是否写 ring(此 gate 之后的 body-push 依赖 _push 已执行)
    const cat = categoryFor(event);
    if (event.kind !== EVENT.ITEM && !BUFFERED_KINDS.has(event.kind)) return;
    if (event.kind === EVENT.ITEM && cat == null) return; // 未分类 item(delta 已排除)不入 ring
    if (!this._ingestAllows(cat)) return;
    this._push({ ...event, category: cat });

    // ④ body-push(MESSAGE):⚠️ 必须在 _push 之后——它读 this.seq(_push 预增的那个 seq)
    //    记 pushedFullSeqs 做 poll 去重。MESSAGE 是 forced-core 恒过 gate,故到得了这里。
    if (event.kind === EVENT.MESSAGE && this.emitPush && this._filterAllows(event.text)) {
      this._emitBody(this.seq, event.text);
    }
```

> **为何这个顺序不可乱(复审 MAJOR-3b)**:
> - ② nudge 块(TURN_COMPLETED)**不依赖 seq**,放 gate 早 return 之前——否则 `ingest_categories` 排除 lifecycle 时 nudge 不发、`suppressNudge`/`backgroundTurn` 不复位(粘到下一轮)。
> - ④ body-push 块(MESSAGE)**依赖 `this.seq`**(`_push` 预增),**必须在 `_push` 之后**读——否则 seq 指向上一事件,`pushedFullSeqs` 记错 → poll 对同一 body 重复投递(正是 `_emitBody` 当初要修的回归)。MESSAGE 是 forced-core、恒过入口 gate,所以 `_push` 一定执行、body-push 一定到得了。
> - ①②③④ 严格此序:累积 → nudge/复位 → 写ring → body-push。gate 分支(298-327)、lifecycle 追踪(330-338)在①之前,不动。

4. 加 gate 方法:

```javascript
  _ingestAllows(category) {
    // category==null 到此仅可能是合成 push;富类别的 null 已在 item 3 提前 return。保守放行。
    if (category == null) return true;
    if (FORCED.has(category)) return true;
    return this.ingestCategories == null || this.ingestCategories.has(category);
  }
  _consumeAllows(category, requested) {
    // ⚠️ B2:无 category 的合成事件(stale/turn-stalled/dropped/near-cap)恒放行,绝不吞运维告警
    if (category == null) return true;
    if (FORCED.has(category)) return true;
    return requested.has(category);
  }
```

5. `poll(categories = [])` 出口裁剪。**必须保留现状 poll 的 `deliveredSeq` 游标 + `pushedFullSeqs` 跳过 + `freshGateIds` 去重**(现状 handle.mjs:444-474),只在 `fresh` 循环里**追加** `_consumeAllows` 判据。**绝不**用 `slice(deliveredIndex)`——无此字段,且 ring drop-oldest 使数组下标漂移,`slice` 必错、会重复投递整个 buffer。改写为:

```javascript
  poll(categories = []) {
    this._touch();
    const requested = new Set(categories);
    const out = [];
    if (this.droppedCount > 0) {
      out.push({ kind: "dropped", count: this.droppedCount });
      this.droppedCount = 0;
    }
    const backlog = this.seq - this.deliveredSeq;
    if (backlog >= this.maxBuffered * NEAR_CAP_RATIO) {
      out.push({ kind: "near-cap", backlog, cap: this.maxBuffered });
    }
    const fresh = this.buffer.filter((e) => e.seq > this.deliveredSeq && !this.pushedFullSeqs.has(e.seq));
    const freshGateIds = new Set();
    for (const e of fresh) {
      const { seq, ...rest } = e;
      // 出口 filter:强制核心 + 合成事件(category==null)恒通过;富类别仅当 requested
      if (!this._consumeAllows(rest.category ?? null, requested)) continue;
      out.push(rest);
      if (rest.kind === "requires-action") freshGateIds.add(rest.gate_id);
    }
    this.deliveredSeq = this.seq; // 游标推进对所有 fresh(含被 filter 跳过的)——不重投
    for (const s of this.pushedFullSeqs) if (s <= this.deliveredSeq) this.pushedFullSeqs.delete(s);
    for (const [stableId, rec] of this.gates) {
      if (freshGateIds.has(stableId)) continue;
      out.push({ kind: "requires-action", gate_id: stableId, action_type: rec.actionType, prompt: rec.prompt, schema: rec.schema, open: true });
    }
    return out;
  }
```

> **游标语义决策**:被出口 filter 跳过的 fresh 事件**仍推进 deliveredSeq**(不重投)——它们已在 ring,下次换 categories 也读不回(seq 已过游标)。这是「出口 filter 是每次调用的即时视图,不改投递进度」的取舍;要「未读类别下次仍可读」需 per-category 游标(YAGNI,列 backlog)。此决策记入 spec §4.3。

- [ ] **Step 4: 跑测试验证通过 + push 契约回归(MAJOR-3a)**

Run:
```bash
cd claude-remote-3rd/codex-broker
node scenarios/ring-filter-contract.mjs
# ⚠️ Step 3 重排了 _onEvent 尾段的 nudge/body-push 顺序(push 路径 load-bearing),
# 必须在此就回归三个 push 契约,不能拖到 Phase 6:
node scenarios/push-nudge-contract.mjs
node scenarios/push-body-contract.mjs
node scenarios/push-filter-contract.mjs
```
Expected: `ring-filter-contract: OK` + 三个 push 契约全 OK(nudge 仍发、body-push 用正确 seq 不重投、push_filter 语义不变)。

- [ ] **Step 5: 再生成 + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/scenarios/ring-filter-contract.mjs plugins/codex-subagent/mcp/handle.mjs
git diff --cached --name-status
git commit -m "feat(codex): dual-layer ring filter (ingest/consume) with forced core categories"
```

---

## Phase 4 — filter 参数透传 + reap-persist provenance(manager.mjs)

**目标:** manager 各方法透传 filter 参数(`ingest_categories`/`push_categories`/`reap_mode`/出口 `categories`)到 handle;reap-persist 用 spawn turn 完成瞬间快照(`_backgroundSnapshot`)。await 泛化 + 防丢边**已在 Phase 2b 完成**,此处不重复。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/mcp/manager.mjs`
- Test: `claude-remote-3rd/codex-broker/scenarios/manager-filter-passthrough-contract.mjs`(新建)

**Interfaces:**
- Consumes: handle 的 `ingestCategories`/`pushCategories`(Phase 3)、`poll(categories)`(Phase 3)、泛化 await(Phase 2b)、spawn 的 `_backgroundSnapshot`。
- Produces:
  - `manager.start` 接 `ingest_categories`/`push_categories`/`reap_mode` → handle 构造。
  - `manager.poll(handleId, categories)` 透传出口 filter。**`manager.await` 不加 categories**——await 收蒸馏结论(不 poll ring),按类别深挖用 `ll_poll`。
  - reap-persist 读 `handle._backgroundSnapshot ?? handle.lastFinalizedSnapshot`。

- [ ] **Step 1: 写失败测试 — filter 参数透传 + provenance**

新建 `scenarios/manager-filter-passthrough-contract.mjs`:

```javascript
import assert from "node:assert";
import { McpCodexManager } from "../src/mcp/manager.mjs";
import { CATEGORY } from "../src/codex/events.mjs";

// 用 manager 的 fake 连接器注入(复用既有 spawn-async-contract 的 fake 连接模式);
// 断言:start 传 ingest_categories → handle.ingestCategories 为对应 Set;
//       poll 传 categories → 透传到 handle.poll;
//       reap-persist 读 _backgroundSnapshot。
// (具体 fake 连接器构造照 spawn-async-contract.mjs 顶部 helper 复用)
// 断言 1:start 透传 ingest_categories
{
  const mgr = makeManagerWithFakeConn(); // 见下方 helper 说明
  const { handle: hid } = await mgr.start({ ingest_categories: [CATEGORY.REASONING] });
  const h = mgr.handles.get(hid);
  assert.ok(h.ingestCategories instanceof Set && h.ingestCategories.has(CATEGORY.REASONING));
  assert.ok(!h.ingestCategories.has(CATEGORY.COMMAND));
  await mgr.teardown();
}
// 断言 2(MAJOR-1):resume 对称透传 ingest_categories/reap_mode/push_categories
{
  const mgr = makeManagerWithFakeConn();
  // 先 start+label 落 registry,再 resume 该 label(fake 连接器需支持 resumeThread;照 reclaim-contract 模式)
  const { handle: h0 } = await mgr.start({ label: "L1" });
  await mgr.stop(h0);
  const { handle: hid } = await mgr.resume({ label: "L1", ingest_categories: [CATEGORY.COMMAND], reap_mode: "until-stop" });
  const h = mgr.handles.get(hid);
  assert.ok(h.ingestCategories instanceof Set && h.ingestCategories.has(CATEGORY.COMMAND), "resume 必须透传 ingest_categories(MAJOR-1)");
  assert.equal(h.reapMode, "until-stop", "resume 必须透传 reap_mode");
  await mgr.teardown();
}
console.log("manager-filter-passthrough-contract: OK");
```

> helper `makeManagerWithFakeConn`:照 `spawn-async-contract.mjs` / `reclaim-contract.mjs` 顶部已有的 fake 连接器构造(`connectFn` 注入),不重造。实施时复制该 helper。

- [ ] **Step 2: 跑验证失败**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/manager-filter-passthrough-contract.mjs`
Expected: FAIL — `handle.ingestCategories` undefined(manager.start 未透传)。

- [ ] **Step 3: 实现 — manager.start 透传 filter 参数**

`manager.start`(现状 512-513)把 filter 参数传入 handle 构造:

```javascript
    this.handles.set(handleId, new McpCodexHandle(session, {
      handleId, logger: this.logger, keepAlive: opts.keep_alive === true,
      reapMode: opts.reap_mode ?? opts.reapMode ?? null,
      ingestCategories: opts.ingest_categories ?? null,
      pushCategories: opts.push_categories ?? [],
      emitPush, pushFn: (p) => this._pushNudge(p), pushBody: opts.push_body ?? this.pushBody,
      pushBodyMax: this.pushBodyMax, pushFilter: opts.push_filter ?? this.pushFilter, bodyFn: (p) => this._pushBody(p)
    }));
```

`manager.poll`(现状 674)签名加 `categories` 参数,透传给 `handle.poll(categories)`。**`manager.await` 不改签名/不加 categories**——它 race 完成后读 `lastFinalizedSnapshot`(蒸馏结论),从不 poll ring,加 categories 是悬空 no-op(复审 MAJOR-2)。按类别深挖用 `ll_poll(categories)`。既有内部单参调用 `mgr.poll(handle)` 默认 `[]` 安全,无需改调用点。

**⚠️ MAJOR-1:`manager.resume` 必须对称透传。** `resume`(现状 manager.mjs:538)的解构 `{ thread_id, label, owner_sid, keep_alive, push, push_body, push_filter }` **不含** `reap_mode`/`ingest_categories`/`push_categories`,其 handle 构造(现状 567)也不传——否则 `ll_resume({ ingest_categories:[...] })` 参数静默蒸发。改 resume 签名解构加这三个,handle 构造与 start 对称透传:

```javascript
  async resume({ thread_id, label, owner_sid, keep_alive, push, push_body, push_filter,
                 reap_mode, ingest_categories, push_categories } = {}) {
    // ... 现有 resolve/双挂 guard/resumeThread 不变 ...
    this.handles.set(handleId, new McpCodexHandle(session, {
      handleId, logger: this.logger, keepAlive: keep_alive === true,
      reapMode: reap_mode ?? null,
      ingestCategories: ingest_categories ?? null,
      pushCategories: push_categories ?? [],
      emitPush, pushFn: (p) => this._pushNudge(p), pushBody: push_body ?? this.pushBody,
      pushBodyMax: this.pushBodyMax, pushFilter: push_filter ?? this.pushFilter, bodyFn: (p) => this._pushBody(p)
    }));
    // ...
  }
```

- [ ] **Step 4: 实现 — reap-persist provenance(M4)**

**写入点必须落到代码:** 在 spawn 的 one-shot 完成监听器(现状 manager.mjs:747-754,`session.onEvent` 里 `TURN_COMPLETED` 分支)里,推 rich 完成帧的同时**捕获该 turn 的快照**:

```javascript
    const unsub = session.onEvent((e) => {
      if (e.kind === EVENT.TURN_COMPLETED && (e.turnId == null || e.turnId === turnId)) {
        const snap = handle.lastFinalizedSnapshot ?? handle.snapshotOrPartial();
        handle._backgroundSnapshot = snap; // M4:spawn turn 完成瞬间快照(reap-persist 读它,不被后续 raw turn 覆盖)
        const status = snap.errors?.length ? "completed-with-errors" : "completed";
        this._pushCompletion(handleId, turnId, { thread_id: threadId, status, text: snap.text, tokens: snap.tokens, errors: snap.errors });
        cleanup();
      }
    });
```

reap-persist 落盘处(现状 manager.mjs:402 附近的 `upsertSnapshot`)改读 `handle._backgroundSnapshot ?? handle.lastFinalizedSnapshot`。

- [ ] **Step 5: 跑测试验证通过 + 既有回归全绿**

Run:
```bash
cd claude-remote-3rd/codex-broker
node scenarios/manager-filter-passthrough-contract.mjs
node scenarios/spawn-async-contract.mjs
node scenarios/reclaim-contract.mjs
node scenarios/await-contract.mjs
```
Expected: 全 OK(Phase 2b 已让既有测试全绿,此处只加透传,不应回归)。

- [ ] **Step 6: 再生成 + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/manager-filter-passthrough-contract.mjs plugins/codex-subagent/mcp/manager.mjs
git diff --cached --name-status
git commit -m "feat(codex): manager filter passthrough + reap-persist background snapshot provenance"
```

---

## Phase 5 — 工具面两层化 + 改名(tools.mjs + _build-server.mjs)

**目标:** `codexTools` 产出 11 个工具:9 个 `ll_*` 低层(全参数面:`ll_start`/`ll_resume` 有 `ingest_categories`/`push_categories`/`reap_mode`,`ll_poll` 有出口 `categories`)+ `spawn`/`await` 高层裸名(精简参数,无 categories)。内联 receipt/错误串、instructions 串改名。

**Files:**
- Modify: `claude-remote-3rd/codex-broker/src/mcp/tools.mjs`
- Modify: `claude-remote-3rd/codex-broker/src/mcp/_build-server.mjs`(instructions 串)
- Modify: `claude-remote-3rd/codex-broker/src/mcp/manager.mjs`(内联模型面错误串)
- Test: `claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs`(改断言)

**Interfaces:**
- Consumes: manager 的泛化方法(Phase 4)。
- Produces: 工具名 `ll_start`/`ll_send`/`ll_poll`/`ll_await`/`ll_answer`/`ll_interrupt`/`ll_stop`/`ll_list`/`ll_resume` + `spawn`/`await`;工具总数 11。

- [ ] **Step 1: 改 mcp-tools-contract 断言 → 11 工具 + 新名单(失败测试)**

在 `scenarios/mcp-tools-contract.mjs`(现状断言「10 tools registered」、旧名单),改为:

```javascript
const EXPECTED = ["await","ll_answer","ll_await","ll_interrupt","ll_list","ll_poll","ll_resume","ll_send","ll_start","ll_stop","spawn"];
assert.equal(toolNames.length, 11, "11 tools (9 ll_* + spawn + await)");
assert.deepEqual(toolNames.slice().sort(), EXPECTED);
```

- [ ] **Step 2: 跑验证失败**

Run: `cd claude-remote-3rd/codex-broker && node scenarios/mcp-tools-contract.mjs`
Expected: FAIL — 仍是旧 10 个 `codex_*` 名。

- [ ] **Step 3: 实现 — tools.mjs 两层定义**

重写 `src/mcp/tools.mjs` 的 `codexTools`:低层 9 个函数改名 `ll_*` 并给 `ll_start`/`ll_resume` 加 `ingest_categories`(数组)、`push_categories`(数组)、`reap_mode`(enum);**仅 `ll_poll` 加 `categories`(数组)**——`ll_await`/`await`/`spawn` 收蒸馏结论不加 categories(MAJOR-2)。高层:

```javascript
    {
      name: "spawn",
      description: "异步委派一个 codex turn,立即返回 handle(不阻塞)。结论经完成帧 push 或 await(handle) 收取——默认只回结论(message)+ 门(gate)+ 错误(error)。撞审批门 PIN 并 surface,绝不 auto-decline。用 await(handle) 收结论;要按类别深挖过程事件用 ll_poll(handle, {categories})。",
      params: {
        prompt: STR("任务/指令。", { required: true }),
        handle: STR("在已有 idle handle 上跑续期 turn。"),
        keep_alive: BOOL("完成后保活(until-stop);默认 false=完成即回收。"),
        label: STR("durable 标签(reap 后可 resume)。"),
        timeout_ms: NUM("后台 turn 硬上限 / app-server 死亡兜底(默认 600000)。"),
        cwd: STR("工作目录。"), model: STR("模型覆盖。"),
        sandbox: STR("sandbox 模式。", { enumValues: ["read-only", "workspace-write", "danger-full-access"] }),
        approval_policy: STR("审批策略(自治非交互用 never)。"),
        base_instructions: STR("替换 codex 系统提示。"),
        developer_instructions: STR("追加 developer 指令。"),
        personality: STR("人格预设。", { enumValues: ["none", "friendly", "pragmatic"] }),
        config: OBJ("codex 配置覆盖。")
      },
      handler: async (a = {}) => { /* manager.spawn(a),内部置 reap_mode/push,receipt 用 spawn/await 命名 */ }
    },
    {
      name: "await",
      description: "阻塞至多 attach_timeout_ms 收取一个 handle 在飞 turn 的**蒸馏结论**(TaskOutput 对等)。对任意在飞 turn 有效(不限 spawn)。idle 即返(有快照返快照,否则 idle);撞 pinned gate 返 gated。要按类别深挖过程事件用 ll_poll。",
      params: {
        handle: STR("handle。", { required: true }),
        attach_timeout_ms: NUM("最长阻塞 ms(默认 30000)。")
      },
      handler: async (a = {}) => { /* manager.await(a.handle, a.attach_timeout_ms) —— 无 categories */ }
    }
```

顶部加数组描述符 helper:

```javascript
const STR_ARRAY = (description) => ({ type: "array", items: "string", required: false, description });
```

并在 `_build-server.mjs` 的 `paramsToZodShape` 支持 `type:"array"`:

```javascript
    } else if (spec.type === "array") {
      field = z.array(z.string());
```

所有 handler 的 receipt 文案(`Drive it with codex_send/codex_poll` → `ll_send/ll_poll`;`codex_await` → `await`)与 `manager.mjs` 内联错误串(466/504/719/809:`codex_start`→`ll_start`、`codex_spawn`→`spawn`、`codex_resume`→`ll_resume`、`codex_await`→`await`)全部改名。

- [ ] **Step 4: 改 _build-server.mjs instructions 串**

把 instructions(现状 _build-server.mjs 内)整段旧工具名叙述改写为两层描述(low `ll_*` 原语 + high `spawn`/`await`),含类别 filter 说明。

- [ ] **Step 5: 跑验证通过**

Run:
```bash
cd claude-remote-3rd/codex-broker
node scenarios/mcp-tools-contract.mjs
node scenarios/mcp-server-smoke.mjs
```
Expected: 全 OK(mcp-server-smoke 的计数断言若仍写 10,一并改 11)。

- [ ] **Step 6: 再生成 + 提交**

```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun scripts/sync-core.mjs
cd /home/xp/src/neighbors
git add -- claude-remote-3rd/codex-broker/src/mcp/tools.mjs claude-remote-3rd/codex-broker/src/mcp/_build-server.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs claude-remote-3rd/codex-broker/scenarios/mcp-server-smoke.mjs plugins/codex-subagent/mcp/tools.mjs plugins/codex-subagent/mcp/_build-server.mjs plugins/codex-subagent/mcp/manager.mjs
git diff --cached --name-status
git commit -m "feat(codex): two-layer tool surface (ll_* primitives + spawn/await), rename all tools"
```

---

## Phase 6 — 全仓 sweep + 断言/文档更新(收尾)

**目标:** 消除所有旧 `codex_*` 工具名残留(用户面、测试断言、活文档),确保 boot-smoke 与 drift-guard 全绿。

**Files:**（非源码,逐项 sweep)
- `plugins/codex-subagent/test-selfcheck.mjs`(名单 + 计数)
- `plugins/codex-subagent/.claude-plugin/plugin.json`、仓库根 `.claude-plugin/marketplace.json`
- 活文档:plugin `docs/{ARCHITECTURE,README,ROADMAP,BACKLOG,CHANGELOG}.md`、`agents/codex-driver.md`、`skills/driving-codex-subagent/SKILL.md`
- broker 活文档:`claude-remote-3rd/{CHANGELOG,ROADMAP}.md`、`codex-broker/README.md`、`docs/decisions/2026-07-04-codex-mcp-face.md`

- [ ] **Step 1: 全类型 sweep 找残留(用 rg -uu,不用仓库 grep 包装)**

Run:
```bash
cd /home/xp/src/neighbors
rg -uu -n 'codex_(start|send|poll|answer|interrupt|stop|list|resume|spawn|await)' \
  plugins/codex-subagent claude-remote-3rd --glob '!**/node_modules/**' --glob '!**/.git/**' | grep -v '\.output'
```
Expected: 列出所有残留 hit;逐一 triage(代码断言/用户面/活文档 → 改;历史 spec/plan/archive → 判定加注解或跳过)。

- [ ] **Step 2: 改 plugin test-selfcheck 名单 + 计数**

`plugins/codex-subagent/test-selfcheck.mjs:56-61`:`"10-tool registration"` → `"11-tool"`;断言串改为 Phase 5 Step 1 的 `EXPECTED` 排序名单;所有 `10` 计数 → `11`。

- [ ] **Step 3: 改 plugin.json / marketplace.json 用户面描述**

把 description、userConfig 描述里的 `codex_start`/`codex_stop`/`codex_spawn` 等改为 `ll_start`/`ll_stop`/`spawn`。

- [ ] **Step 4: 更新活文档(含 await 语义变更叙述)**

ARCHITECTURE §3 工具表、README、CHANGELOG(记本次破坏性重构)、ROADMAP(标记里程碑达成)、`codex-driver.md`/`SKILL.md`(改名 + 「await 现在收任意 turn 结论、不再只收 spawn」的叙述)、ADR-034 加 dated 注解指向本 spec。

- [ ] **Step 5: 跑两个 test-selfcheck 全绿(drift-guard + boot-smoke)**

Run:
```bash
cd /home/xp/src/neighbors/plugins/codex-subagent && bun test-selfcheck.mjs
cd /home/xp/src/neighbors/claude-remote-3rd/codex-broker && bun test-selfcheck.mjs
```
Expected: 两个全绿(drift-guard vendored ≡ source;boot-smoke 11 工具名单)。

- [ ] **Step 6: 再 sweep 一次确认零残留(排除历史文档)**

Run:
```bash
cd /home/xp/src/neighbors
rg -uu -n 'codex_(start|send|poll|answer|interrupt|stop|list|resume|spawn|await)' \
  plugins/codex-subagent/{mcp,codex,agents,skills,test-selfcheck.mjs,.claude-plugin} \
  claude-remote-3rd/codex-broker/src claude-remote-3rd/codex-broker/scenarios | grep -v '\.output'
```
Expected: 空(源码/测试/工具面零残留;历史 spec/plan 的引用已在 Step 1 判定)。

- [ ] **Step 7: 提交收尾**

```bash
cd /home/xp/src/neighbors
git add -- plugins/codex-subagent/test-selfcheck.mjs plugins/codex-subagent/.claude-plugin/plugin.json .claude-plugin/marketplace.json plugins/codex-subagent/docs plugins/codex-subagent/agents plugins/codex-subagent/skills claude-remote-3rd/CHANGELOG.md claude-remote-3rd/ROADMAP.md claude-remote-3rd/codex-broker/README.md claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md
git diff --cached --name-status
git commit -m "chore(codex): sweep tool renames across tests, user-facing config, live docs"
```

---

## 收尾(实施完成后)

- **合并态评审(review-merged-state)**:派 subagent 扫集成缺陷——归一化↔ring↔poll↔tools 全链路 category 一致性、spawn=糖 等价性、双层 filter 默认值端到端。
- **billed 真机验收(§9)**:真 codex 下富类别 payload 形态(reasoning summary/content、fileChange changes[]、command 串)与两层工具 wire 名。已预授权直接跑。
- **活文档同步**:ARCHITECTURE/README/CHANGELOG/ROADMAP(§sync-live-docs)。
- **记忆更新**:MEMORY.md 若有 codex 工具名指针,同步改名。
