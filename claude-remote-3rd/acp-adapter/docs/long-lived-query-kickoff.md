# Kick-off — long-lived per-session query rewrite (Phases B–E)

> 文档约定：英文一段 + 中文一段交叉双语(用户母语中文)。代码标识符保持英文半角。
>
> **Purpose / 用途:** paste the fenced block below into a FRESH, context-free Claude Code session to
> continue this refactor seamlessly. The design is fully specified in the plan-of-record:
> [`long-lived-query-plan.md`](long-lived-query-plan.md) (read it first).
> **用途:** 把下面 fenced 块原样粘进一个**全新、无上下文**的会话即可无缝继续本次重构。设计已在 plan-of-record 完整规格化:[`long-lived-query-plan.md`](long-lived-query-plan.md)(先读它)。

## Current state / 当前状态

> **✅ SHIPPED — Phases B, C, and D are DONE and on `main` (commit `dcb2912`).** The long-lived
> per-session `query()` + streaming consumer is wired into `prompt`/`cancel` (LOCAL backend);
> Managed-Agents keeps its per-turn model behind an `ExecutionBackend` seam; in-place rewind runs via
> quiesce+recreation (Phase D was folded into the cutover — recreation is a prerequisite for a green
> cutover, since in-place rewind is a shipped feature); `dispose()`→teardown-all wires on
> `connection.closed`. `bun test` green (190 pass, per-file coverage ≥80%), typecheck + lint clean,
> `reduce.ts` verbatim; verified by the D-C real-`claude` gate (`scenarios/dc-smoke.ts`). The concrete
> cutover design + two adversarial-review rounds + the D-C result live in
> [`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md) (the as-built record).
> **Only Phase E remains deferred** (full FIFO prompt-queueing + orphan-handling +
> `setModel`/`interrupt`/`rewindFiles` surface + checkpointing opt-in). The paste-ready block below is
> now HISTORICAL (it targeted the C-start hand-off).
>
> **✅ 已交付——Phase B/C/D 完成、在 `main`(提交 `dcb2912`)。** 长命 per-session `query()` + 流式
> consumer 已接进 `prompt`/`cancel`(LOCAL 后端);Managed-Agents 经 `ExecutionBackend` 接缝保留 per-turn
> 模型;in-place rewind 走 quiesce+重建(Phase D 并入切换——recreation 是绿色切换的前置,因 in-place
> rewind 是已交付特性);`dispose()`→teardown 全部 接在 `connection.closed`。`bun test` 绿(190 pass、每文件
> 覆盖率 ≥80%)、typecheck + lint 净、`reduce.ts` 逐字未动;经 D-C 真-`claude` 门(`scenarios/dc-smoke.ts`)
> 核验。切换设计 + 两轮对抗复审 + D-C 结果见
> [`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md)(as-built 记录)。**仅
> Phase E 推迟**。下面 paste-ready 块现为**历史**(它面向 C-起点交接)。

**Phase A is DONE and on `main`** (commit `2810205`): the rich per-session `MessageIndex` (records
ALL ids — user + assistant uuids, role-tagged, in order, from `getSessionMessages`) is shipped in the
CURRENT per-prompt model, zero behaviour change, 118 tests green, mutation-verified. Phases **B–E (the
long-lived consumer rewrite) remain** — that is what the new session does.

**Phase A 已完成、在 `main`**(提交 `2810205`):富 per-session `MessageIndex`(记录**全部 id**——user + assistant uuid、role-tagged、有序,来自 `getSessionMessages`)已在**当前 per-prompt 模型**交付,行为零变化,118 测试绿,经 mutation 验证。剩 **B–E(长命 consumer 重写)** —— 新会话做这个。

**Phase B prewarm landed (commit `f96b6f4`).** Two zero-coupling, golden-safe building blocks for Phase B are already on `main`, test-reachable but NOT wired into `prompt()` — the new session must **REUSE them, not rebuild them**:
- `resetTurnScratch(state)` in `src/reducer/state.ts` — the C3 per-turn allowlist (resets the usage accumulators + stopReason; never touches the mid-message echo scratch or cross-turn maps). Allowlist verified field-by-field against `reduce.ts`; 4 unit tests in `test/state.test.ts`.
- `Pushable<T>` in `src/pushable.ts` — the streaming-input bridge (a session's prompts push onto it, the long-lived `query()` drains it via `for await`). Ported minimal from stock `utils.ts`, kept deliberately tiny (post-`end()` push ignored); 7 unit tests in `test/pushable.test.ts`.
Both passed an independent adversarial review to consensus. The new session starts at the **consumer** (`createSessionQuery` + `runConsumer` + the programmable fake), using these two as-is.

**Phase B 预热件已落地(提交 `f96b6f4`)。** 两个零耦合、golden 安全的积木已在 `main`,测试可达但**未接进 `prompt()`**,新会话应**直接复用、不要重建**:`src/reducer/state.ts` 的 `resetTurnScratch`(C3 per-turn 白名单,逐字段对 `reduce.ts` 核实过,4 个单测)、`src/pushable.ts` 的 `Pushable<T>`(流式输入桥,从 stock 移植极简版,7 个单测)。二者均过独立对抗复审至共识。新会话从 **consumer**(`createSessionQuery` + `runConsumer` + 可编程 fake)起步,这两个拿来即用。

**Phase B-main landed (commit `bbb5e92`) — the consumer + contract suite are DONE, test-reachable, NOT wired into prompt().** `src/consumer.ts` = `createSessionRuntime(deps)`: owns one query() lifecycle over an injectable `QueryFactory`; lazy query creation on first submit (D6), a `Pushable` input, turn correlation off the raw echo, settle-at-result gated on `!cancelled`, cancel via interrupt + 30s backstop, husk-guard, process-death reaping. Turns SERIALIZED (D3). `src/turn.ts` gained a shared `applyReduceResult` (driveTurn delegates to it). `test/consumer.test.ts` = 21 contract tests over a programmable adversarial fake. Reviewed by **three** independent adversarial rounds to consensus — key design decisions that came out of review (KEEP THEM in the cutover):
- **Orphan bookkeeping lives at the RESULT SITE, not in `ensureActiveTurn`** (an empty-queue short-circuit there leaked the count → hang). `pendingOrphanResults` is decremented when the orphan result is seen.
- **Every path that does NOT settle a turn with a result MUST `resetTurnScratch(state)`** — `reduce()` folds usage into the shared `state.accumulated`, so an unattributed (orphan / consumed-cancelled / stray) result would otherwise leak usage into a later echo-less turn.
- Result→turn correlation is purely positional (results carry no promptUuid); it is correct **only** under the SDK's single ordered FIFO stream. Cross-turn handoff / an orphan arriving after the next turn's echo is provably-unreachable there and is explicitly **Phase E**.

**Phase B-main 已落地(提交 `bbb5e92`)—— consumer + 契约套件完成、测试可达、未接进 `prompt()`。** `src/consumer.ts` 的 `createSessionRuntime`(见上英文);turn.ts 抽出共享 `applyReduceResult`;21 个契约测试跑可编程对抗 fake;过**三轮**独立对抗复审至共识。复审定的关键设计(cutover 时保留):orphan 计数在 **result 现场**递减(放 `ensureActiveTurn` 会因空队列短路泄漏→挂起);**任何不结算 turn 的 result 路径都必须 `resetTurnScratch`**(否则 orphan/consumed-cancelled/stray 的用量泄漏给下一 echo-less 轮);result→turn 相关是纯位置式(result 无 promptUuid),仅在 SDK 单条有序 FIFO 流下正确,跨轮/迟到 orphan 不可达、属 **Phase E**。

**新会话从 Phase C(cutover)起步。** 待解设计点:`createSessionRuntime` 是写给 **local** Agent SDK 长命 query 的;而现有 `Driver` 接口(`runTurn` per-turn)同时服务 local 与 **Managed-Agents**(MA)后端。Cutover 时须决定二者如何共存 —— 长命 consumer 走 local 路径,MA 保留 per-turn `runTurn` 模型;`session.ts` 的 `prompt/cancel` 按后端分派。这是 Phase C 的头一个决策,plan-of-record 未显式覆盖(MA driver 是 plan 之后加的)。

**A NEW SESSION STARTS AT PHASE C (the cutover).** Open design point: `createSessionRuntime` is written for the **local** Agent SDK's long-lived query, but the existing `Driver` seam (`runTurn`, per-turn) serves BOTH the local backend AND the **Managed-Agents** (MA) backend. The cutover must decide how they coexist — the long-lived consumer is a local-path concern; MA keeps its per-turn `runTurn` model; `session.ts`'s `prompt/cancel` dispatch by backend. This is Phase C's first decision; the plan-of-record does not cover it (the MA driver landed after the plan).

---

## Paste-ready kick-off prompt / 可粘贴的 kick-off 提示词

```text
You are continuing a MAJOR architectural refactor of the `claude-acp` subproject in
/home/xp/src/neighbors — a SHARED, multi-session, Bun-native git repo (other Claude
sessions work here concurrently; honour the SHARED-REPO git discipline below). The
refactor: move claude-acp from a PER-PROMPT `query()` model to a LONG-LIVED per-session
`query()` (the stock adapter's model), enabling a live `Query` handle (interrupt/setModel/
rewindFiles) + recording all message ids + the v2 server-mode foundation.

CWD CONVENTION: run all `bun`/`git`/`tsc` from the `claude-remote-3rd/acp-adapter/` subdir; paths below are
relative to the neighbors repo ROOT (i.e. `claude-remote-3rd/acp-adapter/...` from the root, bare `src/...`/
`test/...`/`refs/...` from INSIDE `claude-remote-3rd/acp-adapter/`).

READ, IN ORDER, BEFORE TOUCHING CODE:
  1. claude-remote-3rd/acp-adapter/docs/long-lived-query-plan.md  — THE PLAN-OF-RECORD (4-round-adversarially-
     reviewed, bilingual). The four conflicts C1–C4, the "Consumer correctness" load-bearing
     invariants, the File-by-file, the Phasing A–E, the Test seam, the settled Decisions
     (D1/D2/D3/D-C/D-D/D6), the Scope-honesty. This is your spec — follow it.
  2. claude-remote-3rd/acp-adapter/docs/long-lived-query-kickoff.md — this kick-off (current state).
  3. The code you change: claude-remote-3rd/acp-adapter/src/session.ts (createSessionManager — the per-prompt
     model you are rewriting; Phase A already added `index: MessageIndex` + `indexTranscript`),
     src/turn.ts (driveTurn → becomes the shared `applyReduceResult` + the consumer body),
     src/reducer/{reduce.ts (REUSED VERBATIM — do not change), state.ts (add the allowlist
     `resetTurnScratch`), rewind.ts (Phase-A index, done)}, src/agent.ts/serve.ts (add
     dispose()→teardown-all), test/session.test.ts (the fake-SDK contract tests you rewrite),
     test/connection.test.ts (the in-process serve()+ClientSideConnection pattern for the new
     integration test), test/smoke.test.ts (only does initialize+newSession — NOT consumer coverage).
  4. The STOCK REFERENCE (local-only, git-ignored, Apache-2.0): refs/claude-agent-acp/src/acp-agent.ts
     — the long-lived model you PORT (Pushable input ~2981/3208; runConsumer ~1020–2136; turn-
     correlation by echo uuid ~1846–1875; settle-at-result ~1695–1704; cancel/interrupt ~2138–2201;
     closeQueryStream ~2222–2231; teardownSession ~2235–2260; processDied ~2108–2114). DO NOT vendor
     or commit anything from refs/.

LOCKED DECISIONS (from the plan; do not relitigate):
  - PATH: Phase A shipped standalone (done). Now do B → C → D; E is deferred.
  - D3 SERIALIZE turns now (R4 `busy` stays a hard reject; busy now means "a turn's deferred
    unsettled"); defer full FIFO prompt-queueing + orphan-handling to Phase E; do NOT advertise
    `promptQueueing` until then.
  - D1 `enableFileCheckpointing`: plumb but leave OFF; `rewindFiles` stays rejected (Phase-4, out of scope).
  - D2 in-place rewind = query-RECREATION at the next prompt's START, after QUIESCING the old
    consumer (set `session.quiescing=true`, abort cancelController, the consumer's abort branch
    checks `if (quiescing||evicted) return` and EXITS, await session.consumer, clear quiescing).
    Abort ALONE only WAKES the loop → "abort+await" without the flag DEADLOCKS (C1).
  - D6 LAZY query creation on first prompt (keeps newSession sync, preserves R1).
  - R1: set `options.sessionId` only on the FIRST createSessionQuery (unify ACP id == SDK id).

CONSUMER-CORRECTNESS INVARIANTS (the only safety net — the live path is NOT in-process-coverable):
  - Correlation reads the RAW SDK message (rawMsg.type==="user" && rawMsg.uuid===turn.promptUuid),
    NOT reduce()'s output — the reducer INTENTIONALLY drops isReplay→NONE (reduce.ts:479-483); keep that.
  - Settle at `result` (the reducer's settle), NOT the trailing idle; settleActive idempotent.
  - Every stream-ending path (done/abort/catch) settles or REJECTS every unsettled deferred; on
    process-death classify (processDied) → failAllTurns + EVICT; deferreds REJECT, never hang.
  - Husk-guard (`queryClosed`) on every entry (prompt/cancel/load/resume/fork).
  - `resetTurnScratch` is an EXPLICIT ALLOWLIST: MUST reset accumulated/lastAssistant*/stopReason
    (else usage double-counts, reduce.ts:573); MUST NOT reset streamedBlocks/currentStreamMessageId
    (else mid-message echo drops blocks); NEVER reset messageIdToUuid/toolUseCache/subagentParents/
    contextWindowSize/cwd.

TASK — do Phase B FIRST (per the plan), then C, then D:
  - PHASE B: **`Pushable` (src/pushable.ts) + `resetTurnScratch` (src/reducer/state.ts) already
     landed in commit `f96b6f4` — REUSE them, do NOT rebuild.** Build the FULL consumer
     (createSessionQuery + the existing `Pushable` + runConsumer/ensureConsumer +
    turn-correlation + cancel + closeQueryStream/teardownSession + the live message index) AND its
    COMPLETE programmable-fake contract suite — test-reachable but NOT yet wired into prompt(). The
    fake must be PROGRAMMABLE to emit ADVERSARIAL interleavings (echo-after-result, mid-message echo,
    trailing-idle-after-next-activation, post-cancel orphan result) + usage-non-accretion — a happy-
    path-only fake is self-consistent, not an oracle. PROVE the consumer in isolation here so C is just
    the switch. (The exact long-lived + {resume,resumeSessionAt} + replay-flag shape is un-POC'd —
    verify it as you build.)
  - PHASE C: the cutover — switch prompt/cancel to the consumer (serialized turns), move the driveTurn
    body into a shared `applyReduceResult`, add an in-process integration test (connection.test.ts
    style: drive a real prompt()+cancel through serve()+ClientSideConnection with the programmable
    fake). D-C GATE: before committing the cutover, run a MANUAL real-`claude` prompt+cancel once
    through the long-lived consumer under an isolated CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…
    + isolated config dir — CI stays fake-only, but do not merge the cutover without one real turn.
  - PHASE D: in-place rewind via quiesce+recreation (C1); update the shipped in-place-rewind test
    (test/session.test.ts) to the recreation mechanism.
  - PHASE E: DEFERRED — do NOT do FIFO queueing / checkpointing / setModel/interrupt/rewindFiles now.

HARD RULES:
  - SHARED-REPO GIT: stage ONLY your own claude-remote-3rd/acp-adapter/ paths with an explicit pathspec
    (`git add -- claude-remote-3rd/acp-adapter/...`); NEVER `git add -A`/`.`/`-am`; verify `git diff --cached
    --name-status` is claude-remote-3rd/acp-adapter/ only before every commit; conventional commits via `git commit -F
    <file>` (backticks corrupt in `-m`). Other sessions have unrelated WIP in the tree — do not touch it.
  - BILINGUAL DOCS: any doc you write/update is "English paragraph + Chinese paragraph" interleaved.
  - PER-PHASE adversarial review: dispatch an INDEPENDENT adversarial subagent to review each phase
    (correctness + the consumer invariants + non-vacuous tests, proven by mutation probes) and reach
    consensus BEFORE the per-phase pathspec commit. Keep each phase suite-green (bun test + bun run
    typecheck + bun run lint; >=80% per-file coverage).
  - `reduce.ts` is REUSED VERBATIM — the golden / neutral-compat / gap-8 tests must stay green.

EXIT CRITERIA (whole refactor): one long-lived `query()` per session; prompts push onto a Pushable +
await their turn's settle; cancel via interrupt + 30s backstop; teardown/husk/orphan-reaping correct;
in-place rewind via quiesce+recreation; the rich id index populated live (user uuids from the echo);
dispose()→teardown-all on connection.closed; all tests green incl. the adversarial-fake contract suite
+ the in-process integration test; the D-C real-claude smoke run once before the cutover commit; living
docs updated (the plan's File-by-file + a gap-8-style as-built doc). Then update README/spec status.
```

## Notes for the orchestrator / 给协调者的话

This is a large, risk-concentrated rewrite of a just-shipped core; the plan deliberately front-loads
Phase B (prove the consumer in isolation) so the Phase-C cutover is low-drama. Let each phase finish
(adversarial review + commit) before the next. If a phase's review surfaces a DESIGN problem (not just
a bug), pause and update the plan-of-record + discuss, don't push through.

这是对刚交付核心的大体量、风险集中的重写;计划刻意把 Phase B(隔离验证 consumer)前置,使 Phase-C 切换不惊险。每个 phase 完成(对抗复审 + 提交)再做下一个。若某 phase 的复审暴露**设计**问题(非单纯 bug),暂停、更新 plan-of-record 并讨论,别硬推。
