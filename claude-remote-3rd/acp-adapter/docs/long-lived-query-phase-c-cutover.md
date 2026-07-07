# Phase C cutover — design decision + concrete plan

> 文档约定：英文一段 + 中文一段交叉双语。代码标识符、类型名、方法名保持英文半角。
>
> This is the concrete Phase-C design the plan-of-record ([`long-lived-query-plan.md`](long-lived-query-plan.md)) left open: how the long-lived local consumer and the per-turn Managed-Agents (MA) backend coexist. It is an ADR-style addendum, reviewed adversarially before any code.
> 这是 plan-of-record 留白的 Phase-C 具体设计：长命 local consumer 与 per-turn Managed-Agents(MA) 后端如何共存。它是 ADR 式补遗，动代码前先对抗复审。

## Context / 背景

Phase A (rich `MessageIndex`) + Phase B (the `createSessionRuntime` long-lived consumer + its 21-test programmable-fake contract suite) are on `main` (`2810205`, `f96b6f4`, `bbb5e92`), test-reachable but NOT wired into `prompt()`. Phase C is the cutover. Since the plan-of-record was written, a second backend landed: `createManagedAgentsDriver` drives `/v1/sessions` over HTTP+SSE through the `Driver` seam (`runTurn` per-turn + `forkSession`/`getSessionMessages`). The long-lived consumer is a LOCAL-only concern (it owns one SDK `query()` per session); MA has no long-lived-query analogue. The cutover must let both coexist.

Phase A(富 `MessageIndex`)+ Phase B(`createSessionRuntime` 长命 consumer + 21 个可编程-fake 契约测试)已在 `main`,测试可达但未接进 `prompt()`。Phase C 是切换。plan-of-record 写就后新增了第二后端:`createManagedAgentsDriver` 经 `Driver` seam(per-turn `runTurn` + `forkSession`/`getSessionMessages`)驱动 `/v1/sessions` 的 HTTP+SSE。长命 consumer 是 **local 专属**(每会话拥有一个 SDK `query()`);MA 没有长命-query 对应物。切换必须让二者共存。

## Decision 1 — dispatch by backend; MA keeps its per-turn model / 决策 1:按后端分派;MA 保留 per-turn 模型

Per the kickoff's stated direction. Introduce a per-session turn-execution split inside the ONE session manager:
- **local** → the long-lived `createSessionRuntime` (consumer.ts) via a real `QueryFactory`.
- **MA** → the existing per-turn `driver.runTurn` + `driveTurn` path, UNCHANGED.

依 kickoff 既定方向。在**同一个** session manager 内引入 per-session 的轮次执行分派:local 走长命 `createSessionRuntime`;MA 走既有 per-turn `driver.runTurn` + `driveTurn`,**原样不动**。

### The seam / 接缝

`getSessionMessages` + `forkSession` are needed by BOTH backends (load/resume/fork are backend-shared, turn-model-agnostic). Only the turn strategy differs. So the manager takes an `ExecutionBackend` that always carries the two shared caps + EXACTLY ONE turn strategy:

`getSessionMessages` + `forkSession` **两个后端都要**(load/resume/fork 是后端共享、与轮次模型无关);只有轮次策略不同。故 manager 收一个 `ExecutionBackend`,恒带两个共享能力 + **恰好一个**轮次策略:

```ts
interface SharedBackend {
  getSessionMessages(sdkSessionId: string, opts: { dir: string }): Promise<unknown[]>;
  forkSession(sdkSessionId: string, opts: { dir: string; upToMessageId?: string }): Promise<{ sessionId: string }>;
}
type ExecutionBackend =
  | ({ mode: "long-lived"; createQuery: QueryFactory } & SharedBackend)   // local
  | ({ mode: "per-turn"; runTurn: Driver["runTurn"] } & SharedBackend);   // MA (+ legacy local per-turn)
```

The public constructors keep their signatures (back-compat), only their wiring changes:
公开构造器签名不变(向后兼容),只改接线:
- `createSessionManager(connection, sdk)` → builds a `{ mode:"long-lived", createQuery: createLocalQueryFactory(sdk), ...sdk }` backend (LOCAL is now long-lived). `createLocalQueryFactory` 从注入的 `sdk` 建长命 backend。
- `createSessionManagerWithDriver(connection, driver: Driver)` → builds a `{ mode:"per-turn", ...driver }` backend (MA + any legacy per-turn Driver). MA 路径不变。
- Both delegate to a private `createSessionManagerFor(connection, backend)`.

`createLocalSdkDriver` (per-turn local) stays EXPORTED and usable via `createSessionManagerWithDriver` (legacy per-turn local), but is no longer the production local path. `createAgent` is untouched: it already picks `createSessionManagerWithDriver(conn, maDriver)` for MA and `createSessionManager(conn, sdk)` for local — the latter now yields the long-lived manager automatically.

`createLocalSdkDriver`(per-turn local)仍导出、仍可经 `createSessionManagerWithDriver` 用(legacy per-turn local),但不再是生产 local 路径。`createAgent` 不动:它已为 MA 选 `createSessionManagerWithDriver(conn, maDriver)`、为 local 选 `createSessionManager(conn, sdk)`,后者现在自动产出长命 manager。

### Why NOT unify MA into the runtime surface / 为何不把 MA 也塞进 runtime 接口

A fuller design would wrap MA's per-turn model in the same `{ submit, cancel, teardown, isBusy }` surface as the long-lived runtime, giving `prompt`/`cancel` zero branching. Rejected for Phase C: it would force MA onto a shared per-session `SessionState` + `resetTurnScratch` (MA currently uses a fresh `createInitialState()` per turn), a behaviour change to a just-shipped backend that Phase C's risk budget shouldn't absorb. Recorded as a possible future refactor once both backends are battle-tested. (record-not-adopted.)

更彻底的设计会把 MA 的 per-turn 模型也包成与长命 runtime 相同的 `{ submit, cancel, teardown, isBusy }` 接口,使 `prompt`/`cancel` 零分支。Phase C 不采:那会逼 MA 用共享 per-session `SessionState` + `resetTurnScratch`(MA 现在每轮 fresh `createInitialState()`),是对刚交付后端的行为改动,不该占 Phase C 的风险预算。记为二者都久经考验后的未来重构候选。

## Decision 2 — the Session record + shared reducer state / 决策 2:Session 记录与共享 reducer 状态

The long-lived path needs ONE per-session `SessionState` (C3) whose `messageIdToUuid` IS `session.messageIdToUuid` (so `resolveRewindUuid` / fork read the same map `reduce()` writes). The `Session` record grows:

长命路径需要每会话**一份** `SessionState`(C3),其 `messageIdToUuid` **就是** `session.messageIdToUuid`(使 `resolveRewindUuid`/fork 读到 `reduce()` 写的同一张 map)。`Session` 记录扩展:

```ts
interface Session {
  cwd: string;
  sdkSessionId: string | undefined;
  messageIdToUuid: Map<string, string>;   // assistant projection (unchanged)
  index: MessageIndex;                     // rich id index (unchanged; user uuids now live from the echo)
  resumeAt: string | undefined;            // one-shot in-place-rewind arm (unchanged)
  busy: boolean;                           // control-op (load/resume/fork) in flight
  // long-lived only:
  state?: SessionState;                    // the ONE per-session reducer state (aliases messageIdToUuid)
  runtime?: SessionRuntime;                // lazy (D6), created on first prompt
  abort?: AbortController;                 // per-turn (MA) only — unchanged
}
```

For MA (`per-turn`) `state`/`runtime` stay undefined; MA keeps its per-prompt fresh `createInitialState()` aliased to `session.messageIdToUuid` exactly as today.

MA(`per-turn`)的 `state`/`runtime` 保持 undefined;MA 仍每 prompt fresh `createInitialState()` 别名 `session.messageIdToUuid`,与今日完全一致。

**Alias + cwd wiring (the manager MUST establish these — review caveat + MEDIUM):** when the long-lived path creates the per-session `SessionState` (at `ensureRuntime`, lazily), it MUST (a) set `state.messageIdToUuid = session.messageIdToUuid` (so `reduce()`/`recordIndex` write the same map `resolveRewindUuid`/fork read) and (b) seed `state.cwd = session.cwd`. Both survive every turn + recreation (`resetTurnScratch` touches neither, state.ts:92-98). `session.index` (the rich `MessageIndex`) is passed INTO `createSessionRuntime` by reference so the consumer's live `recordIndex` and the manager's `indexTranscript` share one index object.

**别名 + cwd 接线(manager 必须建立——复审 caveat + MEDIUM):** 长命路径创建 per-session `SessionState`(在 `ensureRuntime` 惰性)时必须 (a) 设 `state.messageIdToUuid = session.messageIdToUuid`(使 `reduce()`/`recordIndex` 写、`resolveRewindUuid`/fork 读同一张 map),(b) 种子 `state.cwd = session.cwd`。二者都跨轮 + 重建存活(`resetTurnScratch` 都不碰,state.ts:92-98)。`session.index`(富 `MessageIndex`)按引用传入 `createSessionRuntime`,使 consumer 的 live `recordIndex` 与 manager 的 `indexTranscript` 共享一个 index 对象。

## Decision 3 — busy / serialization: ONE uniform synchronous bracket on BOTH backends / 决策 3:busy/串行化——两后端同一套同步 bracket

D3 serializes turns; load/resume/fork reject while a turn is in flight; `cancel` is never busy-gated. **The long-lived `prompt` uses the SAME `enter()`/`session.busy` bracket as the per-turn path** — set `session.busy = true` SYNCHRONOUSLY at entry (before any await), `await runtime.submit(text)` (which holds the whole turn, exactly as `await driveTurn` does today), clear in `finally`. This closes the check-then-act window with zero reliance on `runtime.isBusy()` timing (review MEDIUM): while a long-lived turn is in flight, `session.busy` is held, so a concurrent `fork`/`resume`/`load` (which checks `session.busy` in `enter()`) rejects, and a concurrent `prompt` rejects too.

D3 串行轮次;load/resume/fork 在轮次在途时拒绝;`cancel` 从不 busy 门控。**长命 `prompt` 用与 per-turn 完全相同的 `enter()`/`session.busy` bracket** —— 入口**同步**置 `session.busy=true`(在任何 await 前),`await runtime.submit(text)`(它像今天的 `await driveTurn` 一样持整轮),`finally` 清。这以零 `runtime.isBusy()` 时序依赖关掉 check-then-act 窗口(复审 MEDIUM):长命轮在途时 `session.busy` 被持有,并发 `fork`/`resume`/`load`(`enter()` 查 `session.busy`)与并发 `prompt` 都拒。

- `prompt` (both): `enter(session)` (sync `busy=true`) → `try { return await turn }` → `finally { busy=false }`. long-lived awaits `runtime.submit`; per-turn awaits `driveTurn` — unchanged.
- `cancel` (both): NOT busy-gated; dispatch by backend (Decision 3a below).
- `loadSession`/`resumeSession`/`unstable_forkSession`: `enter()` rejects on `session.busy` (unchanged), sets it for their duration.

`runtime.isBusy()` remains for the standalone contract tests (no manager) + introspection, but the manager's serialization rests on `session.busy` alone, so no timing subtlety leaks into the manager. The shipped R4 test is REWRITTEN for the long-lived mechanism: a gated long-lived query keeps the turn's deferred unsettled (so `session.busy` stays held) → an overlapping fork rejects `busy`; releasing the turn's `result` settles it → the fork succeeds.

`runtime.isBusy()` 仍供独立契约测试(无 manager)+ introspection,但 manager 的串行化只靠 `session.busy`,无时序微妙漏进 manager。已交付的 R4 测试按长命机制**重写**:gated 长命 query 使轮次 deferred 未结(故 `session.busy` 持续)→ 重叠 fork 拒 `busy`;放出轮次 `result` settle → fork 成功。

### Decision 3a — `cancel` dispatch is EXPLICIT (guards the silent-no-op HIGH-2) / 决策 3a:cancel 分派必须显式(防静默 no-op)

The shipped `cancel` is `sessions.get(id)?.abort?.abort()`. A long-lived session has `abort === undefined`, so WITHOUT an explicit runtime branch every long-lived cancel silently does NOTHING (the interrupt + 30s backstop never runs → `prompt()` uncancellable, a regressed shipped capability, review HIGH-2). Dispatch:
```ts
async cancel(params) {
  const session = sessions.get(params.sessionId);
  if (!session) { return; }
  if (backend.mode === "long-lived") { await session.runtime?.cancel(); }  // undefined runtime (never-prompted) → correct no-op
  else { session.abort?.abort(); }
}
```
A dedicated cutover test asserts a long-lived in-flight turn ACTUALLY cancels (interrupt called + settle `cancelled`), so the no-op can never silently ship.

已交付 `cancel` 是 `sessions.get(id)?.abort?.abort()`。长命会话 `abort===undefined`,**不加显式 runtime 分支则每次长命 cancel 静默什么都不做**(interrupt + 30s 兜底不跑 → `prompt()` 不可取消,回归了已交付能力,复审 HIGH-2)。故显式按 `backend.mode` 分派(见上);未 prompt 的会话 `runtime` 为 undefined → 正确 no-op。一个专门的 cutover 测试断言长命在途轮**确实**被取消(interrupt 调用 + settle `cancelled`),使 no-op 永不可能静默上线。

## Decision 4 — the real local QueryFactory + the adopted-session resume seed (HIGH-1) / 决策 4:真的 local QueryFactory + 被收养会话的 resume 种子

### HIGH-1 — the runtime MUST express "adopted → resume on first prompt" / 运行时必须能表达「被收养 → 首个 prompt 就 resume」

The shipped consumer hardcodes `let firstCreate = true` (consumer.ts:119) with NO seed in `SessionRuntimeDeps`, so the FIRST `submit()` on ANY runtime builds `options.sessionId` (CREATE). That is wrong for every session with a pre-existing SDK transcript at first prompt: `resumeSession`-adopted (session.ts:312/128), a forked child (session.ts:346), `loadSession`-then-prompt — all set `session.sdkSessionId` before the first prompt, and the per-turn model correctly derives `firstPrompt = session.sdkSessionId === undefined` (session.ts:257) → `resume` not `sessionId` (local-sdk.ts:32). The long-lived runtime dropped that derivation → CREATE-with-an-existing-id → silent context loss. No B/C test caught it (all drive a fresh `sess_1`; the gap-8 fake collapses `sessionId ?? resume`).

已交付 consumer 硬编码 `let firstCreate = true`(consumer.ts:119),`SessionRuntimeDeps` 无种子,故任何 runtime 的**首个** `submit()` 都建 `options.sessionId`(CREATE)。对首个 prompt 时已有 SDK transcript 的会话全错:`resumeSession` 收养、forked child、`loadSession` 后 prompt —— 它们首个 prompt 前都已设 `session.sdkSessionId`,per-turn 模型正确地推 `firstPrompt = session.sdkSessionId === undefined` → `resume` 而非 `sessionId`。长命 runtime 丢了这个推导 → 用已存在 id CREATE → 静默丢上下文。B/C 测试都没抓到(全跑 fresh `sess_1`;gap-8 fake 把 `sessionId ?? resume` 折叠)。

**Fix:** `SessionRuntimeDeps` gains `resume?: string` — the `session.sdkSessionId` captured at runtime creation (undefined ⟺ brand-new session). The consumer seeds `let firstCreate = deps.resume === undefined;`. Because the id is unified (ACP id == SDK id, R1) and every adopted/forked/new-then-prompted session's `sdkSessionId` equals its own map key == `deps.sessionId`, the createQuery `resume` value is `firstCreate ? undefined : sessionId` for BOTH the first-create-of-an-adopted-session and every recreation — one rule. The manager passes `resume: session.sdkSessionId` at `ensureRuntime`, mirroring the per-turn `firstPrompt` derivation exactly. A NEW contract test drives an adopted-first-prompt (seed `resume:"prior"`) and asserts the first `createQuery` got `firstCreate:false`.

**解法:** `SessionRuntimeDeps` 增 `resume?: string` —— runtime 创建时捕获的 `session.sdkSessionId`(undefined ⟺ 全新会话)。consumer 种子 `let firstCreate = deps.resume === undefined;`。因 id 统一(ACP id==SDK id,R1)且每个收养/forked/新建后已 prompt 的会话 `sdkSessionId` 都等于自己的 map 键 == `deps.sessionId`,createQuery 的 `resume` 值对「收养会话首次创建」与「每次重建」统一为 `firstCreate ? undefined : sessionId` —— 一条规则。manager 在 `ensureRuntime` 传 `resume: session.sdkSessionId`,与 per-turn 的 `firstPrompt` 推导完全镜像。新增契约测试驱动收养首 prompt(种子 `resume:"prior"`),断言首个 `createQuery` 得 `firstCreate:false`。

### The factory + onSessionId reconciliation (HIGH-3) + cwd (MEDIUM) / 工厂 + onSessionId 归一 + cwd

`createLocalQueryFactory(sdk): QueryFactory` builds, per `CreateQueryParams`:
```ts
const q = sdk.query({
  prompt: input,                                  // the Pushable (async-iterable → control methods exist)
  options: {
    cwd,
    ...(firstCreate ? { sessionId } : { resume }),                // R1 / C1 / HIGH-1
    ...(resumeSessionAt !== undefined ? { resumeSessionAt } : {}),// Phase-D recreation (Decision 5)
    includePartialMessages: true,
    canUseTool: canUseTool as unknown as CanUseTool,
    abortController: abort,
    extraArgs: { "replay-user-messages": "" },
  },
});
try { await q.initializationResult(); }
catch (e) { /* resume-not-found ("No conversation found with session ID" | "Query closed before response received") → RequestError.resourceNotFound(sessionId); else rethrow */ }
return wrapQuery(q, onSessionId);   // tap the first system:init: build-drift warning + FORWARD session_id (HIGH-3), else pass through
```
- **HIGH-3 (onSessionId reconciliation):** `CreateQueryParams` KEEPS an `onSessionId?: (id: string) => void`; the `next()` wrapper forwards the SDK-reported `session_id` from the first `system:init` (as the per-turn `tapSessionId` did, local-sdk.ts:51-63) so the manager reconciles `session.sdkSessionId` for later fork/backfill. The runtime's own `resume` still uses the unified `sessionId` (R1, D-C-verified).
- **cwd (MEDIUM):** the manager seeds `session.state.cwd = session.cwd` when it creates the per-session `SessionState` (Decision 2) — robust even if the live `initializationResult()` consumes the `system:init` frame so `reduce()` never sees it. `resetTurnScratch` never touches `cwd` (state.ts:92-98), so the seed survives every turn + recreation.

The SDK `Query` (sdk.d.ts:2182) already has `next()`/`interrupt()`/`close()`/`initializationResult()` → structurally a `LongLivedQuery`; the wrapper only taps `next()` (drift + session_id) + maps `initializationResult()`. `enableFileCheckpointing` plumbed unset (D1: OFF). The exact long-lived + `{sessionId/resume/resumeSessionAt}` + replay-flag + init-vs-next shape is the un-POC'd part → the D-C real-`claude` gate verifies it.

SDK `Query`(sdk.d.ts:2182)已有 `next/interrupt/close/initializationResult` → 结构上即 `LongLivedQuery`;wrapper 只 tap `next()`(drift + session_id)+ 映射 `initializationResult()`。`enableFileCheckpointing` 未置位铺线(D1:关)。精确的长命 + `{sessionId/resume/resumeSessionAt}` + replay-flag + init-vs-next 形态是未 POC 部分 → D-C 真-`claude` 门核验。

## Decision 5 — SEQUENCING FINDING: recreation (D2/C1) is a PREREQUISITE for a green cutover, not a later phase / 决策 5:排期发现——recreation 是绿色切换的前置,不是后续阶段

The plan-of-record sequenced Phase D (in-place rewind via quiesce+recreation) AFTER Phase C. But in-place rewind (`session/resume` + `_meta.claudeCode.rewind` → arm `resumeAt` → next prompt applies `resumeSessionAt`) is a SHIPPED, working feature in the per-turn model. Cutting local over to long-lived WITHOUT recreation would REGRESS it (the shipped in-place-rewind test in `session.test.ts` asserts the next prompt carries `resumeSessionAt`; in a long-lived query, `resumeSessionAt` is creation-only → unreachable without recreation). Silently no-op'ing the rewind would swallow a real capability (violates never-swallow-errors); skipping the test would leave a red/omitted phase.

plan-of-record 把 Phase D(quiesce+recreation 的 in-place rewind)排在 C 之后。但 in-place rewind(`session/resume` + `_meta.claudeCode.rewind` → arm `resumeAt` → 下一 prompt 应用 `resumeSessionAt`)在 per-turn 模型里是**已交付、可用**的特性。local 切到长命而**不做** recreation 会**回归**它(`session.test.ts` 的在途测试断言下一 prompt 带 `resumeSessionAt`;长命 query 里 `resumeSessionAt` 是创建期专属 → 不重建就不可达)。静默把 rewind no-op 会吞掉真能力(违反 never-swallow-errors);跳过测试则留一个红/缺的阶段。

**Resolution: fold the C1 recreation mechanism into the runtime AS PART OF the cutover.** `SessionRuntime.submit` gains an optional `{ resumeAt?: string }`; when set, the runtime QUIESCES the old consumer (`quiescing=true` → abort `cancelController` → the abort branch checks `if (quiescing) return` and EXITS → `await consumer` → clear `quiescing`), `closeQueryStream`-lite (reset for recreation, NOT husk), `createQuery({ firstCreate:false, resume, resumeSessionAt })`, then pushes + ensures the new consumer. "Phase D" then reduces to: recreation-specific CONTRACT tests over the programmable fake (quiesce-exits-without-deadlock, resumeSessionAt reaches the recreated query, one-shot clear) + rewriting the shipped `session.test.ts` in-place-rewind test to the recreation mechanism. The runtime mechanism ships in the cutover commit so no phase is ever red.

**解法:把 C1 recreation 机制并入切换。** `SessionRuntime.submit` 增可选 `{ resumeAt?: string }`;置位时 runtime **静默**旧 consumer(`quiescing=true` → abort `cancelController` → abort 分支查 `if (quiescing) return` 退出 → `await consumer` → 清 `quiescing`),recreation 式重置(非 husk),`createQuery({ firstCreate:false, resume, resumeSessionAt })`,再 push + 起新 consumer。「Phase D」于是缩为:针对可编程 fake 的 recreation 契约测试(静默不死锁、resumeSessionAt 到达重建 query、一次性清除)+ 把在途 `session.test.ts` 在途-rewind 测试改到 recreation 机制。runtime 机制随切换提交落地,任何阶段都不红。

### Two load-bearing implementation constraints on the quiesce/recreation (review MEDIUM + LOW) / recreation 的两条承重实现约束

1. **`if (quiescing) return` sits at the TOP of `takeAbortPath` (consumer.ts:256), BEFORE `settleActive`/`expectOrphanIfUnconsumed`.** The as-shipped abort branch settles the active turn `"cancelled"` and RE-ARMS (consumer.ts:260-266) — it does NOT exit except on `queryClosed`. If the quiescing check is placed AFTER the settle, a rewind would wrongly settle-cancel the caller's own rewind turn or bump the orphan counter. Placed at the top, quiescing exits cleanly with the turn still queued for the recreated consumer to pick up via its echo. (Plan C1: "abort + await WITHOUT the flag DEADLOCKS", plan:141 — the flag + top placement is the whole point.)
2. **Recreation MUST NOT call the husk `closeQueryStream` (which does `input.end()`, consumer.ts:423).** `Pushable.end()` is terminal and post-`end()` pushes are silently dropped (pushable.ts:19-37) → a recreated query would get a DEAD input and the rewind prompt would vanish. Recreation uses a distinct `recreateQuery()` that `query.close()`s the OLD query + resets `query`/`consumer`/`cancelController` + re-`createQuery(...)` but KEEPS the same live `input` Pushable. The husk `closeQueryStream` stays only for genuine stream-end/teardown.

1. **`if (quiescing) return` 放在 `takeAbortPath`(consumer.ts:256)最顶端、在 `settleActive`/`expectOrphanIfUnconsumed` 之前。** 已交付 abort 分支 settle 活跃轮 `"cancelled"` 并**重armed**(consumer.ts:260-266),除 `queryClosed` 外不退出。若把 quiescing 检查放 settle 之后,rewind 会错误地把调用者自己的 rewind 轮 settle-cancel 或 bump orphan 计数。放最顶端则干净退出、轮次仍排队等重建 consumer 经 echo 接手。2. **recreation 绝不调 husk `closeQueryStream`(它做 `input.end()`,consumer.ts:423)。** `Pushable.end()` 终态、`end()` 后 push 静默丢(pushable.ts:19-37)→ 重建 query 会拿到**死** input、rewind prompt 消失。recreation 用独立 `recreateQuery()`:`query.close()` 旧 query + 重置 `query`/`consumer`/`cancelController` + 重 `createQuery(...)`,但**保留同一活 `input` Pushable**。husk `closeQueryStream` 只留给真流终止/teardown。

This changes NO locked decision (D2 says recreation IS the mechanism; only its PHASE ordering shifts). Flagged for the reviewer + the user.
此举不改任何锁定决策(D2 本就规定 recreation 是机制;只挪了它的**阶段**次序)。已向复审者 + 用户标注。

## Decision 6 — dispose()→teardown-all on connection.closed / 决策 6:connection.closed 时 dispose()→teardown 全部

REQUIRED by the plan (v2-server foundation): the manager exposes `dispose()` that `teardown()`s every live runtime (aborts subprocesses, ends inputs) + clears the map. `serve()` wires `connection.closed.then(() => agent.dispose?.())`. `index.ts`'s `process.exit(0)` stays correct for stdio's one-connection-per-process, but `dispose()` is what a multi-connection server needs (else a closed connection leaks its sessions' subprocesses). The `Agent` returned by `createAgent` gains an optional `dispose`.

计划要求(v2-server 地基):manager 暴露 `dispose()`,teardown 每个活 runtime(abort 子进程、end 输入)+ 清 map。`serve()` 接 `connection.closed.then(() => agent.dispose?.())`。`index.ts` 的 `process.exit(0)` 对 stdio 单连接仍对,但多连接 server 需要 `dispose()`(否则关掉的连接会泄漏其会话的子进程)。`createAgent` 返回的 `Agent` 增可选 `dispose`。

`dispose()` iterates a `[...sessions.values()]` SNAPSHOT (defensive against `onEvicted` deleting from the map mid-iteration; review LOW).
`dispose()` 迭代 `[...sessions.values()]` **快照**(防 `onEvicted` 迭代中删 map;复审 LOW)。

## Decision 7 — process-death eviction removes the session (with an identity guard) / 决策 7:进程死亡驱逐移除会话(带身份守卫)

The runtime's `onEvicted` callback (process-death path) must delete the session from the manager's map, so a post-death `prompt`/`resume` hits `resourceNotFound` (fresh) rather than a husk runtime. Wire it with an IDENTITY GUARD so a LATE-firing eviction cannot drop a freshly re-adopted successor bearing the same unified id (review LOW): `onEvicted: () => { if (sessions.get(sessionId) === session) sessions.delete(sessionId); }`.

runtime 的 `onEvicted`(进程死亡路径)必须把会话从 manager map 删除,使死后 `prompt`/`resume` 命中 `resourceNotFound`(全新)而非 husk runtime。接线带**身份守卫**,使**迟发**的驱逐不会误删同一统一 id 的新收养后继(复审 LOW):`onEvicted: () => { if (sessions.get(sessionId) === session) sessions.delete(sessionId); }`。

## File-by-file / 逐文件

- **`src/driver/local-sdk.ts`** — add `createLocalQueryFactory(sdk): QueryFactory` (Decision 4: options shape + resume-not-found mapping + the `next()` wrapper that taps `system:init` for drift + forwards `session_id` via `onSessionId`); keep `createLocalSdkDriver` (legacy per-turn) + `AgentSdk`/`defaultAgentSdk`.
- **`src/consumer.ts`** — `SessionRuntimeDeps` gains `resume?: string` (HIGH-1 seed) → `firstCreate = deps.resume === undefined`; `CreateQueryParams` gains `onSessionId?` (HIGH-3); `submit(promptText, opts?: { resumeAt?: string })` + the quiesce+recreation mechanism (`quiescing` field, top-of-`takeAbortPath` guard, `recreateQuery()` that keeps the live `input`, Decision 5); `onEvicted` used with the manager's identity guard.
- **`src/session.ts`** — the rewrite: `ExecutionBackend` union; `createSessionManagerFor`; `createSessionManager`→long-lived, `createSessionManagerWithDriver`→per-turn; the `Session` record (Decision 2, incl. `state.cwd`/`messageIdToUuid` alias wiring); uniform `enter()`/`session.busy` bracket on `prompt` (Decision 3); explicit `cancel` dispatch (Decision 3a); `ensureRuntime` (lazy D6, passes `resume: session.sdkSessionId`, `onSessionId` → reconcile `session.sdkSessionId`, `onEvicted` identity guard); `dispose()` snapshot (Decision 6); load/resume/fork reuse `backend.getSessionMessages`/`forkSession`. `replaySessionHistory` reuses the shared `applyReduceResult`.
- **`src/agent.ts`** — return `dispose` on the `Agent`; local path now long-lived automatically (no code change beyond dispose plumb).
- **`src/serve.ts`** — wire `connection.closed` → `agent.dispose?.()`.
- **`test/session.test.ts`** — rewrite the fake to a long-lived-query fake; rewrite R4 (busy) + in-place-rewind (recreation) tests; keep fork-core/load/resume/adopt coverage green.
- **`test/connection.test.ts`** — add an in-process integration test: drive a real `prompt()` + `cancel` through `serve()` + `ClientSideConnection` with the programmable long-lived fake injected as the SDK `query`.
- **`test/consumer.test.ts`** — add the recreation contract tests (Decision 5).
- Pre-existing lint (unrelated to this work, in committed MA files): `src/driver/managed-agents.ts:62` dead `result` initializer + `test/support/stub-ma.ts:20` `Bun` not in eslint globals. Fixed in a separate `chore` commit so the phase exit criterion (lint green) is met.

## Verification / 验收

Each increment suite-green: `bun test` (contract fake suite incl. new recreation tests + the in-process integration test + golden/neutral-compat/gap-8) + `bun run typecheck` + `bun run lint`; ≥80% per-file coverage; `reduce.ts` verbatim. Independent adversarial review to consensus before the pathspec commit (own `claude-remote-3rd/acp-adapter/` paths only). **D-C gate before the cutover commit: one manual real-`claude` prompt+cancel through the long-lived consumer under an isolated `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…` + isolated config dir** — CI stays fake-only.

每增量套件绿:`bun test`(契约 fake 套件含新 recreation 测试 + 进程内集成测试 + golden/neutral-compat/gap-8)+ `typecheck` + `lint`;每文件覆盖率 ≥80%;`reduce.ts` 逐字不动。pathspec 提交前独立对抗复审至共识(只碰自己的 `claude-remote-3rd/acp-adapter/` 路径)。**切换提交前 D-C 门:隔离 namespace + config dir 下手动跑一次真-`claude` prompt+cancel 走长命 consumer** —— CI 仍只用 fake。

## Review log — round 1 (independent adversarial) / 复审记录——第 1 轮(独立对抗)

An independent adversarial subagent attacked all seven surfaces. Verdict: architecture SOUND; two design gaps to close before coding. All incorporated:
独立对抗子代理攻了全部七个面。结论:架构**可靠**;两处设计缺口须动代码前关闭。全部已纳入:

- **HIGH-1 (design gap, blocking) — adopted session's first prompt CREATEs instead of RESUMEs.** `SessionRuntimeDeps.resume?` seed added (Decision 4) + a new adopted-first-prompt contract test. FIXED.
- **HIGH-2 (silent no-op) — long-lived `cancel` no-op if dispatch forgotten.** Explicit `cancel` dispatch spec + a dedicated cancel-actually-cancels test (Decision 3a). FIXED.
- **HIGH-3 (design gap) — lost `onSessionId` reconciliation.** `onSessionId?` kept on `CreateQueryParams`, drift tap forwards `session_id` (Decision 4). FIXED.
- **MEDIUM — quiesce placement / prompt atomicity / cwd seeding / init-vs-next.** Quiesce guard pinned to the top of `takeAbortPath` (Decision 5); prompt uses the uniform synchronous `session.busy` bracket, no `runtime.isBusy()` timing dependence (Decision 3); `state.cwd` seeded at state creation (Decisions 2/4); init-vs-next routed to the D-C gate + made robust by the explicit cwd seed. FIXED / PINNED.
- **LOW — recreation must not `input.end()` / `onEvicted` identity guard / `dispose()` snapshot.** All pinned (Decisions 5/7/6). FIXED.
- **Attacked-and-SOUND (kept):** Decision 5 premise (recreation genuinely required — `session.test.ts:175/178` asserts `resumeSessionAt`), Decision 2 alias survives recreation, orphan bookkeeping intact.

Consensus reached with the reviewer before implementation (see the double-sided closure in the phase log). 与复审者在实现前达成共识(双边闭环见阶段记录)。

## Review log — round 2 (consensus + one adopted refinement) / 复审记录——第 2 轮(共识 + 一处采纳的细化)

The reviewer re-read the amendments and adjudicated ALL HIGH/MEDIUM/LOW findings AGREED-RESOLVED (verifying the HIGH-1 "one rule" against the actual `adopt`/`fork` code: `deps.sessionId === session.sdkSessionId` holds by construction). **Consensus verdict: SOUND to implement now, nothing blocking.** One NEW non-blocking residual raised + ADOPTED:

复审者重读修订,裁定全部 HIGH/MEDIUM/LOW 均 AGREED-RESOLVED(对 `adopt`/`fork` 实码核验了 HIGH-1「一条规则」:`deps.sessionId === session.sdkSessionId` 按构造成立)。**共识结论:现在可实现,无阻塞。** 提出并**采纳**一处 NEW 非阻塞细化:

- **NEW (adopted) — recreation resumes by the RECONCILED id.** `recreateQuery()` resumes by `reconciledSessionId ?? sessionId` (the runtime captures the SDK-reported `session_id` via its own `onSessionId` wiring, seeded from `deps.resume`) rather than the immutable ACP `sessionId`, for graceful-degradation parity with the per-turn model (session.ts:268→local-sdk.ts:34) should the SDK ever report a divergent first-create id. Folded into Decision 4/5. The D-C gate adds an explicit check: "recreation resumes the correct id". Under R1 this is belt-and-suspenders (the two ids are equal).
- **Doc nit (acknowledged):** the "turn still queued during quiesce" phrasing is superseded by the quiesce→recreate→push order (queue empty during quiesce); the deadlock-free-exit correctness holds regardless.

- **NEW(已采纳)——recreation 用归一后的 id resume。** `recreateQuery()` 用 `reconciledSessionId ?? sessionId`(runtime 经自己的 `onSessionId` 接线捕获 SDK 报告的 `session_id`、由 `deps.resume` 种子),而非不可变 ACP `sessionId`,以在 SDK 曾报告分歧首建 id 时与 per-turn 模型优雅降级对齐。并入 Decision 4/5。D-C 门加显式核验「recreation resume 对的 id」。R1 下二 id 相等,此为双保险。
- **文档小瑕(已认)**:「quiesce 期间轮次仍排队」措辞被 quiesce→recreate→push 次序取代(quiesce 时队列空);无死锁早退的正确性不受影响。

## D-C gate result — real-`claude` smoke PASSED / D-C 门结果——真-`claude` smoke 通过

Ran `scenarios/dc-smoke.ts` (drives `createSessionRuntime` + `createLocalQueryFactory(defaultAgentSdk)` against real `claude` 2.1.201, isolated `CLAUDE_CONFIG_DIR` + cwd, NOT in CI) before the cutover commit:
- **Turn 1 (real prompt):** settled `end_turn` with real usage (12231 tokens) — confirms the un-POC'd shape: `sdk.query({ prompt: <streaming Pushable>, options:{ sessionId, includePartialMessages, extraArgs:{"replay-user-messages":""}, canUseTool, abortController } })` accepts the streaming input, `initializationResult()` resolves, the `--replay-user-messages` echo comes back so the turn correlates + settles at `result`.
- **Turn 2 (prompt + cancel):** settled `cancelled` — confirms `interrupt()` + the trailing idle settle a turn cancelled against real `claude`.
- **Finding (harness, not a bug):** the SDK REJECTS a non-UUID `options.sessionId` ("Invalid session ID. Must be a valid UUID."). Production is safe — `newSession` mints `randomUUID()` (R1), and resume/fork ids are prior UUIDs; the smoke was fixed to use `randomUUID()`.
- **R1 CONFIRMED against real claude:** a focused diagnostic (`options.sessionId` = a known UUID) showed the SDK HONORS it — `init.session_id` == the passed UUID, and EVERY message carries the same id (`match=true` throughout). `init` DOES reach the consumer's `next()` (not consumed by `initializationResult()`), so reconciliation via the tap fires; the broadened any-message tap (F2 below) is safe belt-and-suspenders. A second smoke run asserted `onSessionId` fired (reconciled == passed id) → fork-after-first-prompt is safe.

- **发现(harness 非 bug):** SDK 拒绝非 UUID 的 `options.sessionId`(「Invalid session ID. Must be a valid UUID.」);生产安全——`newSession` 铸 `randomUUID()`(R1),resume/fork id 是既有 UUID;smoke 已改用 `randomUUID()`。**R1 对真 claude 已确认:** 聚焦诊断(`options.sessionId`=已知 UUID)显示 SDK **认它**——`init.session_id`==所传 UUID、每条消息同 id(`match=true`);`init` **确实到达** consumer 的 `next()`(未被 `initializationResult()` 消费),故经 tap 归一会触发;F2 的「任意消息」加宽 tap 是安全双保险。第二次 smoke 断言 `onSessionId` 已触发(reconciled==所传 id)→ 首 prompt 后 fork 安全。

## Review log — round 4 (impl adversarial review) / 复审记录——第 4 轮(实现对抗复审)

An independent adversarial subagent reviewed the IMPLEMENTATION (mutation-probing every new test for non-vacuousness). Verdict: runtime logic SOUND (recreation deadlock-free, fresh-input correct, resume-seed/reconciliation right, busy bracket serializes, **MA path byte-identical non-regression**); all new tests non-vacuous. Findings raised + ALL fixed:
独立对抗子代理复审了**实现**(对每个新测试做 mutation 探针验非空)。结论:运行时逻辑**可靠**、新测试皆非空;提出的问题全部已修:

- **F1 (BLOCKING — `bun test` exited 1):** `bunfig.toml` enforces `coverageThreshold=0.8` PER-FILE; the cutover's `serve.ts` `.catch(()=>{})` dropped it to 75% funcs → gate red. FIXED: hoisted a named `disposeOnClose` that LOGS the failure (no silent swallow) + a test for the failure path → `bun test` exits 0, serve.ts 100%/100%.
- **F2 (MEDIUM — reconciliation depended on init reaching `next()`):** FIXED — tap reconciles `session_id` from the FIRST message of ANY type (stock parity, robust if init is ever consumed) + a test + real-claude evidence (above) that init reaches `next()` and R1 holds.
- **F3 (dispose skips `sessions.clear()` on a teardown reject):** FIXED — per-session try/catch in `dispose()`.
- **F4 (process-death during rewind quiesce → rebuild on a dead process):** FIXED — `recreateQuery` husk-guards (`if (queryClosed) throw`) after `await consumer`.
- **F5 (no first-prompt in-place-rewind test):** FIXED — added the adopted-session armed-resumeAt-on-first-create test.
Consensus reached before the pathspec commit. 提交前达成共识。

## Review log — round 3 (ground-truth correction to the recreation input) / 复审记录——第 3 轮(对 recreation input 的实证纠正)

Verified against the stock reference + our `Pushable` semantics BEFORE implementing recreation. The round-2 LOW item said recreation must REUSE the same `input` Pushable without `end()`. **That is wrong** and is REVERSED: our `Pushable`'s `[Symbol.asyncIterator]()` returns a new iterator each call but they SHARE one `queue`/`resolvers` (pushable.ts:15-16,39-54), so two live `for await` loops (the old query's input-drain + the recreated query's) COMPETE for pushed items → the rewind prompt could land on the dead old drain. The stock builds a FRESH `input = new Pushable()` inside every `createSession`/`createSessionQuery` (acp-agent.ts:2981) and `closeQueryStream` `input.end()`s the old one (acp-agent.ts:2229). **Corrected mechanism: recreation END-s the OLD input (stopping the old drain) + `query.close()`s the OLD query, WITHOUT setting the husk `queryClosed=true`, then swaps in a FRESH `input` Pushable for the recreated query; `submit` pushes the rewind prompt onto the CURRENT (fresh) input.** So `input` becomes a mutable `let` reassigned on recreation. The husk `closeQueryStream` (which sets `queryClosed=true` AND ends the input) stays only for genuine stream-end/teardown; recreation uses a distinct `recreateQuery()` that does NOT husk. Flagged to the reviewer at the Phase-C impl review.

在实现 recreation 前对照 stock 参考 + 我们的 `Pushable` 语义核验。第 2 轮的 LOW 项称 recreation 须**复用**同一 `input` 且不 `end()`。**那是错的**,已**反转**:我们的 `Pushable` 的 `[Symbol.asyncIterator]()` 每次返回新迭代器但**共享**一份 `queue`/`resolvers`(pushable.ts:15-16,39-54),故两个活 `for await`(旧 query 的 input-drain + 重建 query 的)会**竞争**推入项 → rewind prompt 可能落到已死的旧 drain。stock 在每个 `createSession`/`createSessionQuery` 内建**全新** `input = new Pushable()`(acp-agent.ts:2981)、`closeQueryStream` `input.end()` 旧的(acp-agent.ts:2229)。**纠正后机制:recreation `end()` 旧 input(停旧 drain)+ `query.close()` 旧 query,但不设 husk `queryClosed=true`,再换入全新 `input` Pushable 给重建 query;`submit` 把 rewind prompt push 到当前(新)input。** 故 `input` 改为可变 `let`、recreation 时重赋。husk `closeQueryStream`(设 `queryClosed=true` 且 end input)只留给真流终止/teardown;recreation 用独立、不 husk 的 `recreateQuery()`。已在 Phase-C 实现复审向复审者标注。
