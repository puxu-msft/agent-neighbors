# Phase E — steering + setModel (spec)

> 文档约定：英文一段 + 中文一段交叉双语。代码标识符、类型名、方法名保持英文半角。
>
> This is a **spec** (what & why + acceptance criteria), not an implementation plan. It builds on the shipped long-lived per-session query ([`../long-lived-query/plan.md`](../long-lived-query/plan.md), [`../long-lived-query/phase-c-cutover.md`](../long-lived-query/phase-c-cutover.md), `dcb2912`) and coexists with the server front-end ([`../ws-http-server/plan.md`](../ws-http-server/plan.md)). 本文是**规格**(做什么/为什么 + 验收),非实施计划;建立在已交付的长命 query 之上,并与 server 前端共存。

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

**Two accepted contract warts (self-review B1/B2 — state them, don't hide them):**
**两个已接受的契约瑕疵(自审 B1/B2,显式声明):**
- **B1 — prompt-1's settle is client-UNPREDICTABLE.** The SAME client action (2nd prompt while busy) settles prompt-1 as `end_turn` (FIFO/atomic turn) OR `cancelled`+steered (merge/tool turn), depending on whether `claude` was mid-tool-use — the client cannot predict which (inherent to the SDK, per PoC). Accepted; the client guidance (README) MUST tell clients an early prompt can settle either way.
  同一客户端动作按 claude 是否在 tool 边界产生不同 settle,客户端无法预测(SDK 固有);接受,但客户端文档须说明。
- **B2 — merged usage is over-attributed to the superseding turn.** The single merged `result`'s usage includes prompt-1's partial work (e.g. PoC #2's `Write(step1)` tokens), all billed to the superseding turn; the superseded turn reports none. Accepted rule: "merged usage is attributed to the turn that owns the `result`." No per-turn split is available. Document it.
  合并 result 的用量含 prompt-1 的部分工作,全归取代者;被取代轮不报。接受规则:「合并用量归拥有 result 的轮」;无法拆分。文档化。

## Consumer changes / consumer 改动

The Phase-B consumer already has the substrate (a `turnQueue`, echo-driven `activateTurn`, `settleActive`); it was deliberately gated to one turn by D3, with cross-turn handoff called out as Phase E ([`../long-lived-query/kickoff.md`](../long-lived-query/kickoff.md)). Phase E:
Phase-B consumer 已有底座(`turnQueue`、echo 驱动 `activateTurn`、`settleActive`);D3 有意闸到单轮,跨轮 handoff 标为 Phase E。Phase E:

1. **`submit` while busy → push, don't reject** (within the owning connection). Enqueue a Turn; push its stamped user message onto the live `input`. Remove/relax the `if (activeTurn || turnQueue.some(!settled)) throw busy` gate.
   忙时 `submit` → push 不拒;入队 Turn、push 到活 `input`;去掉/放松 busy 闸。
2. **On a new echo activating a turn while a DIFFERENT turn is active+unsettled → settle the previous active turn `cancelled` + `_meta.claudeCode.steered` FIRST, then activate the new turn.** (Today `activateTurn` silently switches `activeTurn`, stranding the previous — the exact hang the contract closes.)
   新 echo 激活某轮而另一轮 active+未结 → **先**把前一 active 轮 settle `cancelled`+`_meta.steered`,**再**激活新轮。
3. **Multi-turn turn-state machine + orphan CORE is a REWRITE CANDIDATE, not a re-verify (self-review A1 — the hardest, highest-risk part).** The Phase-B orphan machinery (`pendingOrphanResults`, `cancelledResultSeen`) was built for EXACTLY ONE in-flight turn (its kickoff says "an orphan after the next turn's echo is provably-unreachable [serialized] and is explicitly Phase E"). Phase E makes it reachable. Planning MUST first define an explicit turn-state machine — `queued → active → settled(end_turn | cancelled | steered)`; a `result` has exactly one owner (the active turn); an **orphan = a result with no owner** — and re-derive the orphan rules from it. Undefined interleavings to pin: cancel a QUEUED (not-yet-activated) turn while an earlier turn runs; steer then cancel the steering turn; a stray result after a merge. Budget the orphan core as a partial rewrite, prove with adversarial fake interleavings + the D-E real gate.
   **多轮 turn 状态机 + orphan 核心是重写候选、非重验(自审 A1,最难最险)。** Phase-B orphan 机制是为**单轮在飞**造的;Phase E 让跨轮可达。规划须先定义显式 turn 状态机(`queued→active→settled(end_turn|cancelled|steered)`;一个 result 恰一 owner;**orphan=无 owner 的 result**),据此重推 orphan 规则。待钉交错:在飞时 cancel 排队轮、steer 后 cancel steer 轮、合并后的 stray result。按部分重写预算,用对抗 fake + D-E 真门证。
4. **`applyReduceResult` for the superseded turn:** the merged interaction's frames still flow (the steer's assistant output reaches the client); only the earlier `prompt()` deferred settles `cancelled`. No frames are dropped.
   被取代轮的帧照常流(steer 的助手输出到达客户端);只是前一个 `prompt()` deferred settle `cancelled`,不丢帧。

## Server coexistence — corrected (was DE-5, self-review A3) / server 共存(已修正)

**There is NO server-level "reject a 2nd prompt" test to reconcile** (a self-review correction). The reject-a-2nd-prompt-while-busy behavior lives in the **consumer's D3** — tested by `test/consumer.test.ts:528` ("D3 serialize: a second concurrent submit rejects busy") — code shipped in Phase C, which Phase E legitimately owns and changes. The server registry's `markActive` (`test/server-registry.test.ts:70`) tracks busy for **eviction safety** (don't evict an in-flight session), NOT prompt rejection; cross-connection safety is `registry.claim` (`:8`), untouched by steer.
**不存在**要协调的 server 级「拒第二 prompt」测试(自审修正)。忙时拒第二 prompt 在 **consumer 的 D3**(`consumer.test.ts:528`),是 Phase C 交付、Phase E 合法改的代码。registry 的 `markActive` 是**驱逐安全**、非拒 prompt;跨连接安全是 `registry.claim`,steer 不碰。

So the real requirements are:
故真实要求是:
- **(1)** Rewrite the within-connection reject test (`consumer.test.ts:528`) to the steer/queue semantics. It is MY code, not a foreign server test.
- **(2)** **A queued / steered turn must keep the session `markActive(true)`** so the registry does not evict it mid-steer/mid-queue. `runtime.isBusy()` already counts queued turns; the manager must reflect that into `registry.markActive` (verify the wiring — the server marks active around a prompt; ensure "busy" spans the whole queue, not just the head turn).
- **(3)** **Cross-connection is already safe + unchanged:** `registry.claim` blocks a 2nd connection from adopting an owned `sessionId`, so a concurrent prompt can only ever reach the SAME manager (same connection) — steering is inherently within-owner. Multi-connection reject is preserved for free.
- **(4)** Still coordinate file-level on `session.ts`/`consumer.ts` with the ACTIVE server-mode session (server Phase 3/4 in flight as of 2026-07-07) — small-increment pathspec commits, announce the shared-file edits. This is file-coordination, not test-reconciliation.

## setModel surface / setModel 面

Expose via the ACP **`SetSessionConfigOptionRequest`** (method string **`session/set_config_option`**; NOTE this surface is **@experimental/UNSTABLE** in `@agentclientprotocol/sdk@1.0.0`, not yet spec-standard — see RC-6), broadly as the stock adapter does: a **"model" config option** whose values come from `initializationResult().models`; on set → `runtime.setModel(value)` → `query.setModel(value)` (SDK sig `setModel(model?: string): Promise<void>`, `sdk.d.ts:2206`).
经 ACP `SetSessionConfigOptionRequest`(方法名 **`session/set_config_option`**;该面在 SDK v1.0.0 是 **@experimental/UNSTABLE**、尚非 spec 标准,见 RC-6)暴露:一个 **"model" 配置项**,取值来自 `initializationResult().models`;set 时 → `runtime.setModel(value)` → `query.setModel(value)`。

- **`LongLivedQuery`** gains `setModel(model?: string): Promise<void>`; the local factory delegates to the SDK query; the fake stubs it.
  `LongLivedQuery` 增 `setModel`;local factory 委托 SDK query;fake 桩它。
- **`SessionRuntime`** gains `setModel(model: string)`; a husk (queryClosed) rejects.
  `SessionRuntime` 增 `setModel`;husk 拒。
- **The manager** advertises the "model" option + handles `setSessionConfigOption`. Advertising requires the model list from the factory's `initializationResult()` (currently discarded) — a small plumb.
  manager 广告 "model" 项 + 处理 `setSessionConfigOption`;需把 model list 从 factory 的 `initializationResult()` 引出——小铺线。
- **ACP capability gating:** only advertise the config option if the client supports session config options (`SessionConfigOptionsCapabilities`); neutral clients unaffected.
  仅当客户端支持 session config options 才广告;中立客户端不受影响。

### A2 — availableModels advertisement vs D6 lazy spawn (open decision) / 模型广告 与 D6 惰性 spawn(待决)

`initializationResult().models` is known only at the **first** `createQuery`, which D6 defers to the **first prompt** (no subprocess before). ACP config options are normally advertised at `initialize`/`newSession` — before any prompt. So at session-open we do NOT know the model list. Options:
`initializationResult().models` 只在**首次** `createQuery`(D6 推到首 prompt)才有;ACP 配置项通常在 `newSession`(任何 prompt 前)广告。故会话打开时不知道模型列表。选项:
- **(a) advertise-after-first-init (LEAN)** — emit a `ConfigOptionUpdate` once the first query initializes; the "model" option is absent until the first turn. Preserves D6, honest.
- **(b) eager-spawn** — spawn at `newSession` to read the models. Breaks D6 + sync `newSession`.
- **(c) config/static list** — advertise a configured list; validate at set time against live models.
**Decision:** pin in planning; my lean is **(a)**. `setModel` before the first prompt then falls to B3 below.
**决策**:规划钉;倾向 (a)。首 prompt 前 setModel 见下 B3。

### B3 — setModel timing (open decision) / setModel 时序(待决)
- **Before first prompt** (no query yet): **hold pending** (LEAN), applied as `options.model` at the first `createQuery`, so a client can pick a model before prompting; OR reject.
- **Mid-turn:** `query.setModel()` on a live query — apply to the query (affects the NEXT turn); document that the CURRENT turn is unaffected. Interaction with an in-flight steer: setModel does not settle/alter turns, only the model for subsequent turns.
- **首 prompt 前**:暂存待首建应用(倾向)或拒。**轮中**:作用于 query(影响下一轮),当前轮不受影响;与在飞 steer 无 settle 交互。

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

### Assumptions to re-verify + details to pin (self-review C/D) / 待验假设 + 待钉细节

- **C1 — echo-vs-result ordering is the load-bearing distinguisher.** The contract hinges on a later echo arriving strictly before/after the earlier `result`. Re-verify no ambiguous interleave (reason from the SDK's single ordered FIFO stream, or a targeted PoC). The rule "a turn is steered only if a NEW echo activates it while the prior turn is active-unsettled" is already race-safe IF no `result` can be mis-ordered after the next echo — confirm.
  C1:判别子依赖 SDK 单条有序流,再核实无歧义交错。
- **C2 — fake fidelity (oracle risk).** The fake must replay PoC #2's real shape: assistant + `tool_use` + `tool_result` (turn-1 partial) → THEN the steer echo → assistant(steer) → one `result`. A too-simple fake (echo-2 immediately) is self-consistent, not an oracle ([[self-consistent-needs-independent-oracle]]); the D-E real gate is the backstop.
  C2:fake 须复现 PoC 的部分-turn1-然后-steer 形状,否则自洽非 oracle;D-E 真门兜底。
- **C3 — steer × in-place-rewind recreation.** Define a 2nd prompt (steer) arriving DURING a quiescing `recreateQuery` (input is being ended+swapped): likely drain/reject the queue before recreation, or disallow steer during recreation. Undefined today.
  C3:重建期间到达的 steer 与 input 交换的竞争须定义。
- **D1 — `_meta.claudeCode.steered` shape** in `meta-schema.ts`: `{ steered: true; byPromptUuid?: string; bySessionMessageId?: string }` (the superseding turn's id, to link them) + a decode helper + a test.
  D1:`_meta.claudeCode.steered` 形状 + decode helper + 测试。
- **D2 — `resetTurnScratch` on a MID-TURN activation (steer).** The C3 allowlist was designed for turn boundaries; verify resetting `accumulated`/`lastAssistant`/`stopReason` while turn-1's frames may be mid-flight doesn't corrupt the merged usage or the streamed-block dedup (`streamedBlocks`/`currentStreamMessageId` correctly NOT reset). Test it.
  D2:steer 的 mid-turn 激活上 `resetTurnScratch` 需验不破坏合并用量/去重。

## Acceptance criteria / 验收

- A `session/prompt` while busy (same connection) is pushed onto the live input, never `busy`-rejected; steer merges (1 result, earlier turn `cancelled`+`_meta.steered`) and FIFO sequences (2 results) both correct + contract-tested; no `prompt()` deferred ever hangs.
- `setModel` works via `setSessionConfigOption("model", …)` → `query.setModel`; available models advertised (capability-gated, timing per A2); husk rejects.
- Cross-connection reject preserved by the registry `claim`; a queued/steered turn keeps the session `markActive(true)` (not evicted mid-steer); the within-connection D3 reject test (`consumer.test.ts:528`, MY code) rewritten to steer.
- `bun test` green (incl. the new steer/FIFO/setModel contract tests + the re-derived multi-turn orphan interleavings), typecheck + lint clean, per-file ≥80%, `reduce.ts` verbatim; the D-E real-`claude` gate run once before the steer cutover commit. Independent adversarial review to consensus per phase; file-level coordinate on `session.ts`/`consumer.ts` with the active server-mode work.
- 忙时(同连接)prompt push 不拒;steer/FIFO 均正确且契约测试;无 deferred 挂起。setModel 经标准面工作、模型广告(时序按 A2)、husk 拒。registry claim 保跨连接拒;排队/steer 轮保持 markActive 不被驱逐;连接内 D3 拒测试(我的代码)改 steer。门全绿 + D-E 真门一次 + 每阶段对抗复审 + 与在途 server 工作做文件级协调。

## Decisions settled (do not relitigate) / 已定决策

- **DE-1** Busy → push/steer (within owning connection), not reject. Mechanism = push onto the live input; `claude` merges (tool-turn) or sequences (atomic-turn).
- **DE-2** Superseded turn settles wire `cancelled` + `_meta.claudeCode.steered` (NOT a non-standard `stopReason`); no usage on the superseded turn.
- **DE-3** setModel via ACP `SetSessionConfigOptionRequest` (stock-parity), not custom `_meta`.
- **DE-4** rewindFiles + checkpointing OUT (separate follow-up).
- **DE-5 (corrected)** No server "reject-2nd-prompt" test exists; the within-connection reject is the consumer D3 test (`consumer.test.ts:528`, mine) → rewrite it to steer. Cross-connection reject stays via `registry.claim`; a queued/steered turn must stay `markActive`. File-coordinate on the shared hot files with the active server session.

## Open decisions for planning (self-review, not yet settled) / 规划待决(自审,未定)

- **B3** setModel before first prompt (hold-pending vs reject) + mid-turn semantics — lean: hold-pending applied at first `createQuery`; mid-turn affects the next turn.
- **B4** A FORCED interrupt-and-redirect entry (e.g. `_meta.claudeCode.interrupt:true` on the 2nd prompt → `query.interrupt()` then push, "stop NOW" without waiting for a tool boundary) — IN Phase E or a follow-up? Push-based alone can feel unresponsive for atomic turns. Decide.
- **A2** model-advertisement timing (a/b/c) — lean (a) advertise-after-first-init.
- **B4/A2/B3 未定;A1 的多轮 orphan 状态机在 planning 首先定义。**

## Review corrections — round 2 (independent adversarial) / 复审修正——第 2 轮(独立对抗)

An independent adversarial review found blockers BOTH the spec and the round-1 self-review missed. Direction holds; these are folded in as must-fixes before planning. 独立对抗复审发现 spec 与第 1 轮自审都漏掉的阻塞项;方向不变,作为 planning 前 must-fix 纳入。

- **RC-1 (was CRITICAL) — the real within-connection reject is `session.ts` `enter()`, NOT (just) the consumer D3 gate.** `prompt()` calls `enter()` FIRST (`session.ts:247` throws `RequestError.invalidRequest("session busy")` synchronously at entry), so the consumer's D3 gate (`consumer.ts` `submit`) is **shadowed** for a real `session/prompt` RPC — reachable only by contract tests calling `runtime.submit` directly. Following the round-1 DE-5 (rewrite only the consumer gate) would ship a **DEAD feature end-to-end** (every 2nd prompt still gets "session busy" from `enter()`) with all cited tests green — the self-fooling green the repo forbids. **AND** `enter()` is SHARED by `prompt`/`fork`/`resume`/rewind (`session.ts:398,488,501,519`), so naively removing its busy gate would **regress `session.test.ts:409`** (fork-while-a-prompt-is-busy must still reject). **Correct fix:** relax `enter()` for **prompt-vs-prompt only** (a 2nd prompt while a turn is in flight → steer/push), while **fork/resume/rewind-while-busy still reject** (keep `session.test.ts:409` green, possibly split into a prompt-gate vs control-op-gate). The consumer D3 gate is secondary/shadowed.
  **RC-1(原 CRITICAL)——真正的连接内拒是 `session.ts` 的 `enter()`,不(只)是 consumer D3。** `prompt()` 先调 `enter()`(`session.ts:247` 同步抛「session busy」),故 consumer D3 对真 RPC **被遮蔽**。只改 consumer 会交付**端到端死特性**且测试全绿(仓库禁止的自欺绿)。且 `enter()` 被 prompt/fork/resume/rewind **共享**,裸删会**回归 `session.test.ts:409`**。**正解**:只为 **prompt-vs-prompt** 放松 `enter()`(轮次在飞时第 2 prompt→steer),**fork/resume/rewind-忙时仍拒**(保 `session.test.ts:409` 绿,可拆 prompt-闸 vs 控制-op-闸)。
- **RC-2 (was HIGH) — `markActive`/`session.busy` are per-`prompt()`-`finally`, structurally CANNOT span a steer.** `session.ts:463-466` clears `busy` + `markActive(false)` in each `prompt()`'s finally. A steer = TWO concurrent `prompt()` calls; when the superseded turn-1's `prompt()` returns, its finally runs `markActive(false)` **while turn-2 is still in flight** → the session is briefly idle → an eviction victim (`registry.ts:144` `lruIdleSpawned` skips only `active`). `session.busy` (a boolean, not a counter) is likewise incoherent under two concurrent prompts (re-opens `enter()` for a fork mid-turn-2). **Correct fix:** drive `busy`/`markActive` off a **session-span** (ref-count concurrent prompts, or `runtime.isBusy()`), NOT per-call finally. This is a structural change, not a "verify the wiring."
  **RC-2(原 HIGH)——`markActive`/`session.busy` 是每 `prompt()` finally,结构上跨不了 steer。** 前轮 `prompt()` 返回时 finally `markActive(false)` 而 turn-2 仍在飞 → 会话瞬时 idle → 被驱逐。`session.busy` 布尔在两并发 prompt 下不自洽。**正解**:`busy`/`markActive` 按**会话跨度**(ref-count 或 `runtime.isBusy()`)驱动,非每调用 finally。结构改动,非「验证接线」。
- **RC-3 (was HIGH) — the FIFO ordering distinguisher is now PROVEN (PoC #3).** Round-1's PoC #1 measured counts, not echo-vs-result ORDER; C1 mis-aimed the re-verify. **PoC #3 (`scenarios/steer-poc3.ts` + `.log`) closes it:** an ATOMIC turn (haiku, no tools) shows the 2nd echo arriving **strictly AFTER** result-1 (`steerEchoBeforeResult1=false`) → FIFO. With PoC #2 (tool-turn: echo BEFORE result-1 → steer), the distinguisher "later echo before earlier result ⟺ steer" is empirically confirmed **both ways**. Contract distinguisher SOUND.
  **RC-3(原 HIGH)——FIFO 判别子现已证明(PoC #3)。** PoC #3:原子轮第 2 echo **严格晚于** result-1 → FIFO;配 PoC #2(tool 轮 echo 早于 result-1 → steer),判别子两向都实证。
- **RC-4 (was HIGH) — steering INVALIDATES the `recreateQuery` quiescing invariant → guaranteed hang.** `consumer.ts:292-298`'s abort-path exits WITHOUT settling the active turn, justified by a comment "D3 guarantees no active turn here." Steering breaks that guarantee (a rewind prompt can enter while turn-1 is active) → turn-1's deferred **never settles → hangs** (violates "no deferred hangs"). **Named must-define:** the quiescing/recreation path MUST settle (or explicitly hand off) an active turn now that D3 no longer guarantees none; and define steer-during-recreation (drain/reject the queue first, or disallow steer mid-recreation). The stale comment must be fixed.
  **RC-4(原 HIGH)——steer 使 `recreateQuery` quiescing 不变量失效 → 必挂。** abort 分支不 settle 活跃轮、靠「D3 保证无活跃轮」;steer 打破它 → turn-1 永不 settle。**须显式定义**:quiescing 现在必须 settle/交接活跃轮;并定义 steer-during-recreation。修陈旧注释。
- **RC-5 (was MEDIUM) — the crux orphan rule: steer-supersede must NOT expect an orphan (unlike user-cancel).** Phase-B's `expectOrphanIfUnconsumed` (`consumer.ts:214-218`) assumes a cancelled turn emits a LATER terminal `result` (→ `pendingOrphanResults++`). But in a steer/merge, turn-1 **never emits its own result** (the single result belongs to turn-2). If item-2's "settle previous cancelled+steered" reuses `expectOrphanIfUnconsumed` (the obvious path), it wrongly expects an orphan → **turn-2's real result is eaten as the phantom orphan → turn-2 hangs**. **Rule to encode explicitly:** supersede-by-steer settles the previous turn `cancelled`+`_meta.steered` WITHOUT bumping `pendingOrphanResults`.
  **RC-5(原 MEDIUM)——orphan 关键规则:steer 取代**不**期待 orphan(与用户 cancel 不同)。** steer 合并里 turn-1 无自己的 result;若复用 `expectOrphanIfUnconsumed` → turn-2 的真 result 被当幻影 orphan 吃 → 挂。**显式编码**:steer 取代 settle 前轮 `cancelled`+`_meta.steered` 时**不** bump `pendingOrphanResults`。
- **RC-6 (was MEDIUM) — setModel surface caveats (wire-correctness).** The ACP config-option surface is **UNSTABLE/@experimental** in `@agentclientprotocol/sdk@1.0.0` (`types.gen.d.ts:4198`), NOT "ACP-standard" as the spec said — correct the framing. The method string is **`session/set_config_option`** (`zod.gen.js:1474`), not `session/set_session_config_option`. `SessionConfigOptionsCapabilities` exposes only `boolean?` — there is **no `select?` capability**, yet a "model" option is a `SessionConfigSelect`; so "capability-gated, neutral clients unaffected" is not cleanly satisfiable (gate on the capability object's presence, and accept a neutral client may not model a select option). The cited stock `acp-agent.ts:2298-2364` is upstream code NOT in this repo (parity unverifiable locally). Late-advertisement A2(a) IS protocol-supported (`ConfigOptionUpdate` at `types.gen.d.ts:3826`).
  **RC-6(原 MEDIUM)——setModel 面须修正:** 该面是 **UNSTABLE/@experimental**、非「ACP 标准」;方法名是 **`session/set_config_option`**;无 `select` capability(只 boolean),「capability-gated 中立不受影响」不能干净满足;stock 行号不在本仓库。`ConfigOptionUpdate` 存在,故 A2(a) 晚广告协议支持。
- **RC-7 (was LOW) — usage_update non-monotonic display on a steer.** After the mid-turn `resetTurnScratch`, turn-1's already-emitted `used` climbs then turn-2 climbs from 0 → the client sees `used` dip-then-climb. Merged usage is CORRECT (B2 holds — no result folded into turn-1's `accumulated`); the display artifact should be acknowledged in client guidance.
  **RC-7(原 LOW)——steer 上 usage_update 显示非单调**(reset 后 used 回落再爬);合并用量正确,显示瑕疵需在客户端指引说明。

**Consensus:** direction (push-onto-live-input + `cancelled`+`_meta.steered` + config-option setModel) is SOUND; RC-1..RC-6 must be folded into the PLAN (not left to the implementer). RC-3 is resolved (PoC #3). **共识**:方向可靠;RC-1..RC-6 须并入计划、不留给实现者;RC-3 已解(PoC #3)。
