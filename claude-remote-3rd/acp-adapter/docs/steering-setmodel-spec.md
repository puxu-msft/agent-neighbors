# Phase E — steering + setModel (spec)

> 文档约定：英文一段 + 中文一段交叉双语。代码标识符、类型名、方法名保持英文半角。
>
> This is a **spec** (what & why + acceptance criteria), not an implementation plan. It builds on the shipped long-lived per-session query ([`long-lived-query-plan.md`](long-lived-query-plan.md), [`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md), `dcb2912`) and coexists with the server front-end ([`ws-http-server-plan.md`](ws-http-server-plan.md)). 本文是**规格**(做什么/为什么 + 验收),非实施计划;建立在已交付的长命 query 之上,并与 server 前端共存。

## Context & scope / 背景与范围

The long-lived query unlocked a live `Query` handle + a streaming `Pushable` input. Phase E turns two of those affordances into user-visible capabilities:
长命 query 解锁了活 `Query` 句柄 + 流式 `Pushable` 输入。Phase E 把其中两项变成用户可见能力:

1. **Steering / queueing** — a `session/prompt` that arrives while a turn is in flight is **pushed onto the live input** instead of being rejected (the current D3 `busy` hard-reject). Real `claude` then decides the behavior (proven by PoC, below).
2. **setModel** — expose the live `Query.setModel(model?)` so a client can switch the model mid-session, via the ACP-standard session-config-option surface.

1. **steer/排队** — 轮次在飞时到达的 `session/prompt` **push 进活输入**,而非拒绝(当前 D3 `busy` 硬拒)。真 `claude` 随后自行决定行为(下方 PoC 证)。2. **setModel** — 经 ACP 标准 session-config-option 面暴露活 `Query.setModel(model?)`,让客户端会话中途切模型。

**Out of scope (deferred, not this spec):** `rewindFiles` + `enableFileCheckpointing` (file-state rewind — a separate follow-up; the live handle unblocked it but the surface is unbuilt); full multi-tenant/cross-connection prompt policy. **不在范围**:`rewindFiles` + checkpointing;多租户/跨连接 prompt 策略。

## PoC findings (real `claude` 2.1.201) / PoC 实证结论

Two throwaway PoCs (`scenarios/steer-poc.ts`, `scenarios/steer-poc2.ts`) drove the RAW `sdk.query()` streaming input and pushed a 2nd user message mid-turn. **Load-bearing facts the design rests on:**
两个一次性 PoC 驱动**原始** `sdk.query()` 流式输入,中途 push 第 2 条 user 消息。**设计所依赖的承重事实:**

- **The SDK reads the next input message only at a turn boundary — NOT a byte-stream steer.** A pushed message never edits an in-progress generation.
  SDK 只在轮次边界读下一条输入——不是字节级 steer;push 的消息不改写进行中的生成。
- **Atomic turn (no tool use) → FIFO:** the 2nd message runs as a **separate next turn** after the first turn's `result` (2 echoes, **2 results**, context preserved). PoC #1: `echoes=[P1,STEER]`, 2 results.
  **原子轮(无 tool)→ FIFO**:第 2 条作为**独立的下一轮**在第一轮 `result` 后运行(2 echo、**2 result**、上下文保留)。
- **Tool-using turn → TRUE mid-turn steer:** the 2nd message is injected at the **next tool-use boundary**, and `claude` abandons the current plan to follow it — **within the SAME turn (1 merged `result`)**. PoC #2: after `Write(step1.txt)`, the STEER echo landed **before** turn-1's result, `claude` stopped writing files and replied "APPLE"; **1 result, toolUses=1**.
  **tool 轮 → 真·中途 steer**:第 2 条在**下一个 tool-use 边界**注入,`claude` 放弃当前计划转而执行它——**在同一轮内(1 个合并 `result`)**。PoC #2:`Write(step1)` 后 STEER echo 在 turn-1 result **之前**到达,`claude` 停止写文件、回 "APPLE";**1 result**。
- **Every turn re-emits `system:init`** (same `session_id`); the consumer's first-init tap is unaffected.
  每轮重发 `system:init`(同 `session_id`);consumer 的首-init tap 不受影响。

**Unified mechanism:** for BOTH cases the correct action is the same — **push onto the live input, never reject**. `claude` merges (steer) or sequences (FIFO) on its own. The consumer's job is to correlate + settle correctly. 两种情形正确动作一致——**push 进活输入、绝不拒绝**;由 `claude` 自行合并或排队;consumer 负责正确相关 + settle。

## The settle contract (the novel part) / settle 契约(新颖点)

A mid-turn push yields **2 echoes but sometimes only 1 `result`** (steer/merge) vs **2 results** (FIFO). ACP has no standard for "two `session/prompt` calls, one merged outcome," so we define it:
中途 push 产生 **2 echo 但有时仅 1 result**(steer 合并)vs **2 result**(FIFO)。ACP 无「两个 prompt、一个合并结果」的标准,故我们定义:

- **The distinguisher is echo-vs-result ordering.** A later turn's echo (`rawMsg.uuid === laterTurn.promptUuid`) arriving while an EARLIER turn is active + unsettled (its `result` not yet seen) ⟹ the earlier turn was **steered/superseded**.
  **判别子是 echo 与 result 的先后。** 后一轮的 echo 在前一轮 active+未结(其 result 未见)时到达 ⟹ 前一轮被 steer/取代。
- **Superseded turn settles on the WIRE with the standard `stopReason: "cancelled"`** — because ACP `StopReason` is a **closed, zod-validated enum** (`"end_turn"|"max_tokens"|"max_turn_requests"|"refusal"|"cancelled"`, `schema/types.gen.d.ts:2974`); an out-of-enum `"steered"` would fail a compliant client's schema validation. The "steered" nuance rides in **`_meta.claudeCode.steered: true`** (+ `bySessionMessageId`/`byPromptUuid` of the superseding turn) so an enhanced client distinguishes "steered by a follow-up" from a user cancel, while a neutral client sees a valid `"cancelled"`. This is the fork's established **neutral-wire + `_meta.claudeCode` enrichment** pattern (same as usage/events/subagent). Usage: the superseded turn reports **no usage** (usage only materializes at `result`, which the merged interaction attributes to the superseding turn).
  **被取代轮在线上以标准 `stopReason:"cancelled"` settle** —— 因 ACP `StopReason` 是**封闭、zod 校验的枚举**;越界的 `"steered"` 会让合规客户端 schema 校验失败。「steered」语义走 **`_meta.claudeCode.steered:true`**(+ 取代者的 id),增强客户端可区分「被后续接管」与用户 cancel,中立客户端见合法 `"cancelled"`。这是 fork 既有的**中立线 + `_meta.claudeCode` 增强**模式。被取代轮**不报用量**(用量只在 `result` 出现,合并交互归给取代者)。
- **FIFO case is already correct** via the existing echo→activate + result→settle machinery: turn-1 settles at result-1 (no active turn when echo-2 arrives → activate turn-2 → result-2 settles it). Two clean results.
  **FIFO 已正确**:turn-1 在 result-1 settle,echo-2 到时无 active turn → 激活 turn-2 → result-2 settle。两个干净结果。

## Consumer changes / consumer 改动

The Phase-B consumer already has the substrate (a `turnQueue`, echo-driven `activateTurn`, `settleActive`); it was deliberately gated to one turn by D3, with cross-turn handoff called out as Phase E ([`long-lived-query-kickoff.md`](long-lived-query-kickoff.md)). Phase E:
Phase-B consumer 已有底座(`turnQueue`、echo 驱动 `activateTurn`、`settleActive`);D3 有意闸到单轮,跨轮 handoff 标为 Phase E。Phase E:

1. **`submit` while busy → push, don't reject** (within the owning connection). Enqueue a Turn; push its stamped user message onto the live `input`. Remove/relax the `if (activeTurn || turnQueue.some(!settled)) throw busy` gate.
   忙时 `submit` → push 不拒;入队 Turn、push 到活 `input`;去掉/放松 busy 闸。
2. **On a new echo activating a turn while a DIFFERENT turn is active+unsettled → settle the previous active turn `cancelled` + `_meta.claudeCode.steered` FIRST, then activate the new turn.** (Today `activateTurn` silently switches `activeTurn`, stranding the previous — the exact hang the contract closes.)
   新 echo 激活某轮而另一轮 active+未结 → **先**把前一 active 轮 settle `cancelled`+`_meta.steered`,**再**激活新轮。
3. **Re-examine orphan bookkeeping under multi-turn** — the Phase-B `pendingOrphanResults` / `cancelledResultSeen` logic assumed single-in-flight; the cross-turn interleavings (cancel a queued turn, then a steer, then a result) must be re-verified with adversarial fake interleavings (the Phase-B notes flagged "an orphan after the next turn's echo is Phase E").
   多轮下重审 orphan 记账 —— Phase-B 逻辑假设单轮在飞;跨轮交错须用对抗 fake 重验。
4. **`applyReduceResult` for the superseded turn:** the merged interaction's frames still flow (the steer's assistant output reaches the client); only the earlier `prompt()` deferred settles `cancelled`. No frames are dropped.
   被取代轮的帧照常流(steer 的助手输出到达客户端);只是前一个 `prompt()` deferred settle `cancelled`,不丢帧。

## setModel surface / setModel 面

Expose via the ACP-standard **`SetSessionConfigOptionRequest`** (`session/set_session_config_option`), exactly as the stock adapter does (`acp-agent.ts:2298-2364`): a **"model" config option** whose values come from `initializationResult().models`; on set → `runtime.setModel(value)` → `query.setModel(value)` (SDK sig `setModel(model?: string): Promise<void>`, `sdk.d.ts:2206`).
经 ACP 标准 `SetSessionConfigOptionRequest` 暴露(与 stock 一致):一个 **"model" 配置项**,取值来自 `initializationResult().models`;set 时 → `runtime.setModel(value)` → `query.setModel(value)`。

- **`LongLivedQuery`** gains `setModel(model?: string): Promise<void>`; the local factory delegates to the SDK query; the fake stubs it.
  `LongLivedQuery` 增 `setModel`;local factory 委托 SDK query;fake 桩它。
- **`SessionRuntime`** gains `setModel(model: string)`; a husk (queryClosed) rejects; if no query yet (never prompted) → hold as a pending model applied at first `createQuery` (or reject — decide in planning).
  `SessionRuntime` 增 `setModel`;husk 拒;尚无 query 时暂存待首建应用(或拒——规划时定)。
- **The manager** advertises the "model" option (from the captured `initializationResult().models`) in session capabilities + handles `setSessionConfigOption`. Advertising requires threading the model list out of the factory's `initializationResult()` (currently discarded) — a small plumb.
  manager 广告 "model" 项 + 处理 `setSessionConfigOption`;广告需把 model list 从 factory 的 `initializationResult()` 引出(现被丢弃)——小铺线。
- **ACP capability gating:** only advertise the config option if the client supports session config options (`SessionConfigOptionsCapabilities`); neutral clients unaffected.
  仅当客户端支持 session config options 才广告;中立客户端不受影响。

## Server coexistence (COORDINATION REQUIRED) / server 共存(须协调)

The server plan §9 lists "same-session concurrent writes (server MUST **reject** a 2nd prompt on a busy session — a tested behaviour)" as a boundary. Steering **changes that within-connection behavior** from reject to push/steer. Resolution to reconcile with the server owner BEFORE implementation:
server 计划 §9 把「同 session 并发写:server **必须拒绝**忙 session 的第 2 个 prompt(已测行为)」列为边界。steer **改的正是这个连接内行为**(拒 → push/steer)。实现前须与 server owner 协调的解法:

- **Split the "busy" gate by origin.** A concurrent prompt from a DIFFERENT connection is still rejected (multi-connection safety — the registry's single-owner claim already blocks a 2nd connection from even resuming the id). A concurrent prompt from the OWNING connection (same manager) is a STEER (push). So the server's multi-connection safety is preserved; only the *within-connection* D3 reject becomes steer.
  **按来源拆「busy」闸。** 不同连接的并发 prompt 仍拒(多连接安全——registry 单-owner claim 已挡第 2 连接 resume);**同一(owning)连接**的并发 prompt 是 STEER(push)。server 多连接安全不变,只有连接内 D3 拒变 steer。
- **Verify what the server test actually asserts** (within- vs cross-connection) and update it to the steer semantics if it asserts the within-connection reject. This is the one cross-file seam; treat as a coordination point (the server front-end is recently-built, possibly still active). **Do not silently flip a server-tested behavior — reconcile first.**
  **核实 server 测试到底断言什么**(连接内 vs 跨连接),若断言连接内拒则更新到 steer 语义。这是唯一跨件缝、作协调点。**别静默翻转 server 已测行为——先协调。**

## Test seam / 测试缝

Against the programmable fake (extend `test/consumer.test.ts`'s `FakeQuery`; the fake can emit 2 echoes then 1 OR 2 results):
针对可编程 fake(扩展 `FakeQuery`,可发 2 echo 然后 1 或 2 result):

- **Steer (merge):** push 2 prompts; emit echo-1, assistant, echo-2 (BEFORE any result), then ONE result → assert turn-1 settles `cancelled` + `_meta.claudeCode.steered`, turn-2 settles the result's `end_turn` + usage; usage **not** double-counted.
  steer:push 2、发 echo-1/assistant/echo-2(任何 result 前)、然后一个 result → 断言 turn-1 `cancelled`+`_meta.steered`,turn-2 拿 result;用量不重复。
- **FIFO (sequential):** push 2; echo-1, result-1, echo-2, result-2 → both settle `end_turn` with their own usage.
  FIFO:push 2;echo-1/result-1/echo-2/result-2 → 各自 end_turn。
- **Steer then cancel / cancel then steer / process-death mid-steer** — adversarial interleavings for the re-examined orphan bookkeeping.
  steer-then-cancel / cancel-then-steer / steer 中进程死亡 —— 重审 orphan 的对抗交错。
- **setModel:** `runtime.setModel("m")` → fake records the call; husk rejects; the manager's `setSessionConfigOption("model","m")` round-trips.
  setModel:runtime.setModel → fake 记录;husk 拒;manager 的 setSessionConfigOption 往返。
- **D-E real-`claude` gate** (like D-C): one real steer (tool-turn) → assert 1 merged result + the earlier prompt settled cancelled+steered; one real FIFO (atomic-turn) → 2 results. `scenarios/steer-poc*.ts` are the seed. NOT in CI.
  D-E 真-`claude` 门:一次真 steer(tool 轮)→ 1 合并 result + 前 prompt cancelled+steered;一次真 FIFO(原子轮)→ 2 result。`scenarios/steer-poc*.ts` 为种子。不入 CI。

## Acceptance criteria / 验收

- A `session/prompt` while busy (same connection) is pushed onto the live input, never `busy`-rejected; steer merges (1 result, earlier turn `cancelled`+`_meta.steered`) and FIFO sequences (2 results) both correct + contract-tested; no `prompt()` deferred ever hangs.
- `setModel` works via `setSessionConfigOption("model", …)` → `query.setModel`; available models advertised (capability-gated); husk rejects.
- Server multi-connection reject preserved; the within-connection reject-test reconciled to steer with the server owner.
- `bun test` green (incl. the new steer/FIFO/setModel contract tests + re-verified orphan interleavings), typecheck + lint clean, per-file ≥80%, `reduce.ts` verbatim; the D-E real-`claude` gate run once before the steer cutover commit. Independent adversarial review to consensus per phase.
- 忙时(同连接)prompt push 不拒;steer/FIFO 均正确且契约测试;无 deferred 挂起。setModel 经标准面工作、模型广告、husk 拒。server 多连接拒保留;连接内拒测试与 server owner 协调改 steer。门全绿 + D-E 真门一次 + 每阶段对抗复审。

## Decisions settled (do not relitigate) / 已定决策

- **DE-1** Busy → push/steer (within owning connection), not reject. Mechanism = push onto the live input; `claude` merges (tool-turn) or sequences (atomic-turn).
- **DE-2** Superseded turn settles wire `cancelled` + `_meta.claudeCode.steered` (NOT a non-standard `stopReason`); no usage on the superseded turn.
- **DE-3** setModel via ACP `SetSessionConfigOptionRequest` (stock-parity), not custom `_meta`.
- **DE-4** rewindFiles + checkpointing OUT (separate follow-up).
- **DE-5** Server multi-connection reject preserved; only within-connection D3 reject becomes steer — reconcile the server test with its owner before flipping.
