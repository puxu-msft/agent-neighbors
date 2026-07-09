# claude-acp — long-lived per-session query + rich id index

> **Docs in this feature / 本特性文档台账:** current authority = [`phase-c-cutover.md`](phase-c-cutover.md) (as-built cutover: design + as-built + review log) and this `plan.md` (plan-of-record). Frozen snapshots (historical): [`plan-draft.md`](plan-draft.md) (superseded original draft), the three review rounds [`review-adversarial-1.md`](review-adversarial-1.md) · [`review-adversarial-2.md`](review-adversarial-2.md) · [`review-consensus-3.md`](review-consensus-3.md), and [`kickoff.md`](kickoff.md). Role convention: [`../README.md`](../README.md).
>
> **本特性文档台账：** 当前权威 = [`phase-c-cutover.md`](phase-c-cutover.md)（as-built 切换：设计 + 竣工 + 复审日志）与本 `plan.md`（plan-of-record）。冻结快照（历史）：[`plan-draft.md`](plan-draft.md)（被取代的原始草稿）、三轮复审 [`review-adversarial-1.md`](review-adversarial-1.md) · [`review-adversarial-2.md`](review-adversarial-2.md) · [`review-consensus-3.md`](review-consensus-3.md)、以及 [`kickoff.md`](kickoff.md)。角色约定见 [`../README.md`](../README.md)。

> 文档约定：英文一段 + 中文一段交叉双语(用户母语中文)。代码标识符、类型名、方法名保持英文半角。

## Context / 背景

Today each `prompt()` starts a FRESH `query()` (per-prompt model) and drains it via `driveTurn`,
with a per-prompt `createInitialState()`. This is simple but caps what we can do: no live `Query`
handle (so no `rewindFiles`/`interrupt`/`setModel`), and user-message uuids are invisible (the model
only sees a string prompt in, no `--replay-user-messages` echo). The user's directive: regardless of
`rewindFiles`, **extend the query to session granularity and record all the ids** — it unlocks
file-rewind later, makes a complete id index a natural by-product, and is the v2 server-mode
foundation (spec.md's `SessionStore` seam).

现状:每个 `prompt()` 起一个**全新** `query()`(per-prompt 模型),用 `driveTurn` 抽干,配一份 per-prompt `createInitialState()`。简单,但封了上限:没有常驻 `Query` 句柄(故无 `rewindFiles`/`interrupt`/`setModel`),且看不到用户消息 uuid(模型只收到一个字符串 prompt、无 `--replay-user-messages` 回显)。用户指令:无论是否做 `rewindFiles`,都**把 query 延长到 session 粒度、并记录各种 id** —— 这为后续文件 rewind 解锁,使完整 id 索引成为自然产物,也是 v2 server 模式的地基(spec.md 的 `SessionStore` seam)。

This is a major rewrite of the just-shipped session core, ported from the stock adapter's long-lived
model (`refs/claude-agent-acp/src/acp-agent.ts`, Apache-2.0, read-only reference). The outcome: ONE
`query()` per session whose input is a streaming `Pushable`; a long-lived consumer loop drains it;
prompts push messages + await their turn's settle; the live `Query` enables `interrupt` now and
`rewindFiles` later; a rich per-session id index records user + assistant uuids live.

这是对刚交付的 session 核心的大改写,从 stock 适配器的长命模型移植(`refs/claude-agent-acp/src/acp-agent.ts`,Apache-2.0、只读参考)。成效:每会话**一个** `query()`,输入是流式 `Pushable`;一个长命 consumer 循环抽干它;prompt 往里 push 消息并等自己那一轮 settle;活的 `Query` 现在解锁 `interrupt`、将来解锁 `rewindFiles`;一张富 per-session id 索引实时记录 user + assistant uuid。

## SDK facts that pin the design / 钉住设计的 SDK 事实

`Query extends AsyncGenerator<SDKMessage>` and its control methods (`interrupt()`, `setModel()`,
`rewindFiles()`, `initializationResult()`) exist ONLY when `prompt` is an async-iterable, not a string
(sdk.d.ts:2182–2346). `resumeSessionAt` / `resume` / `sessionId` / `forkSession` /
`enableFileCheckpointing` are all query-**creation** Options (sdk.d.ts:1388–1727) — none can change
mid-stream. `resumeSessionAt` keys on an **assistant** uuid; `rewindFiles` on a **user** uuid.

`Query extends AsyncGenerator<SDKMessage>`,其控制方法(`interrupt()`/`setModel()`/`rewindFiles()`/`initializationResult()`)只在 `prompt` 是 async-iterable(非字符串)时存在(sdk.d.ts:2182–2346)。`resumeSessionAt` / `resume` / `sessionId` / `forkSession` / `enableFileCheckpointing` 全是 query **创建**期 Options(sdk.d.ts:1388–1727)—— 没有一个能中途改。`resumeSessionAt` 以 **assistant** uuid 为键;`rewindFiles` 以 **user** uuid 为键。

## The four hard conflicts + resolutions / 四个硬冲突与解法

**C1 — in-place rewind (`resumeSessionAt`) is creation-only → query-RECREATION at the next prompt's
START, after QUIESCING the old consumer.** In a long-lived query you can't change `resumeSessionAt`
mid-stream. `resumeSession`+rewind arms a one-shot `session.resumeAt`. The NEXT `prompt()`, at its very
start, if `resumeAt` is armed: (1) **QUIESCE the old consumer** — "no in-flight TURN" (R4) ≠ "no
in-flight CONSUMER": the consumer keeps draining the prior turn's BACKGROUND TAIL after its deferred
settled (post-`result` `prompt_suggestion`/idle/task-notification, sdk.d.ts:1685–1697 "keep iterating
after result"). **Abort alone does NOT terminate the loop** — the stock's abort branch only WAKES it
(settles the active turn, re-arms, `continue`s); it exits the `while(true)` ONLY on done / process-death
catch / session-eviction (acp-agent.ts:2100). So set a `session.quiescing = true` flag, then abort
`cancelController`; the consumer's abort branch checks `if (session.quiescing || evicted) return` and
EXITS — terminating the old consumer WHILE keeping the session in the registry (so the husk-guard
doesn't reject this very rewind prompt). `await session.consumer` (now resolves), then clear
`quiescing`. (2) `closeQueryStream` (safe — consumer gone); (3) `createSessionQuery({resume, resumeSessionAt})`;
(4) clear `resumeAt`; (5) proceed (stamp+push+ensureConsumer). `query({resume})` does NOT re-stream
prior turns as notifications (resume restores context, it does not replay — confirmed: our current
model resumes every non-first prompt with no flood, and the gap-8 in-place POC drove 3 resumed turns
with one answer each), so recreation causes no duplicate-notification storm. The shipped test stays
green (asserts the recreated query carries `resumeSessionAt`). NOTE: `forkSession({upToMessageId})` is
NOT a substitute (it branches a NEW session). The EXACT new shape (long-lived consumer +
`{resume,resumeSessionAt}` + replay flag) is not yet POC'd — verify at implementation. Consequence:
each in-place rewind respawns the subprocess (acceptable; the old model respawned every prompt).

**C1 —— in-place rewind 是创建期专属 → 在下一个 prompt 开头、先 QUIESCE 旧 consumer 再 query 重建。** 长命 query 里不能中途改 `resumeSessionAt`。`resumeSession`+rewind 武装一次性 `session.resumeAt`。下一个 `prompt()` 在最开头若 `resumeAt` 已武装:(1) **静默旧 consumer**——「无在途**轮次**」(R4)≠「无在途 **consumer**」:consumer 在其 deferred settle 后仍在抽干上一轮的**背景尾巴**(`result` 之后的 `prompt_suggestion`/idle/task-notification,sdk.d.ts:1685–1697「result 后仍要继续迭代」)。**只 abort 不会终止循环**——stock 的 abort 分支只是**唤醒**它(settle 活跃轮、重armed、`continue`);`while(true)` 只在 done / 进程死亡 catch / 会话驱逐 时退出(acp-agent.ts:2100)。故置 `session.quiescing = true` 再 abort `cancelController`;consumer 的 abort 分支检查 `if (session.quiescing || evicted) return` 而**退出**——终止旧 consumer 的同时**把会话留在注册表里**(这样 husk-guard 不会拒绝这次 rewind prompt 本身)。`await session.consumer`(此刻 resolve),再清 `quiescing`。(2) `closeQueryStream`(安全——consumer 已退);(3) `createSessionQuery({resume, resumeSessionAt})`;(4) 清 `resumeAt`;(5) 照常走(盖 uuid+push+ensureConsumer)。`query({resume})` **不**把先前轮次作为通知重放(resume 是恢复上下文、不是回放——已确认:当前模型每个非首 prompt 都 resume、无洪泛,gap-8 in-place POC 驱了 3 个 resumed 轮、各一个答复),故重建不会造成重复通知风暴。已交付测试照绿(断言重建的 query 带 `resumeSessionAt`)。注意:`forkSession({upToMessageId})` 不能替代(它分叉**新**会话)。**精确**的新形态(长命 consumer + `{resume,resumeSessionAt}` + replay flag)尚未 POC——实现时核。后果:每次 in-place rewind 重启子进程(可接受;旧模型每 prompt 都在重启)。

**C2 — `enableFileCheckpointing` is per-creation → opt-in flag, OFF, plumbed-not-wired.** The user
decoupled `rewindFiles` from the long-lived query. Plumb `session.enableFileCheckpointing` into query
creation but leave it unset this plan; `rewindPoint()` keeps rejecting `rewindFiles`. (Decision D1.)

**C2 —— `enableFileCheckpointing` 是创建期 → opt-in 标志、关闭、铺线不接。** 用户已把 `rewindFiles` 与长命 query 解耦。把 `session.enableFileCheckpointing` 铺进 query 创建、但本计划不置位;`rewindPoint()` 继续拒绝 `rewindFiles`。(决策 D1。)

**C3 — reducer-state relocation → ONE per-session `SessionState` + an ALLOWLIST `resetTurnScratch`.**
Today's `createInitialState()` mixes cross-turn (`messageIdToUuid`, `toolUseCache`, `subagentParents`,
`contextWindowSize`) and per-turn scratch. Resolution: one per-session state; the consumer calls
`resetTurnScratch(state)` on each turn activation. **Define it as an EXPLICIT FIELD ALLOWLIST, not
"everything per-turn"** — because two OPPOSITE footguns now share one `SessionState`:
- MUST reset (else turn N accretes turn N-1): `accumulated`, `lastAssistant`, `lastAssistantTotal`,
  `lastAssistantModel`, `stopReason`. **In particular `accumulated` — the reducer does
  `state.accumulated = addUsage(state.accumulated, msg.usage)` at each `result` (reduce.ts:573); NOT
  zeroing it double-counts usage into every later `PromptResponse.usage`.**
- MUST NOT reset (else mid-message echo drops blocks → duplicate consolidated text): `streamedBlocks`,
  `currentStreamMessageId`. They're already bounded by `handleAssistant`'s `streamedBlocks=[]`
  (reduce.ts:455) + the top-level `message_start` clear (reduce.ts:131, gated `if (topLevel)`).
- NEVER reset (cross-turn): `messageIdToUuid`, `toolUseCache`, `subagentParents`, `contextWindowSize`, `cwd`.
**`reduce.ts` is reused verbatim — golden tests don't move.**

**C3 —— reducer 状态搬迁 → 每会话一份 `SessionState` + 白名单式 `resetTurnScratch`。** 现在 `createInitialState()` 混了跨轮与每轮 scratch。解法:每会话一份状态;consumer 每轮激活时调 `resetTurnScratch(state)`。**它必须按显式字段白名单定义、不是「凡是每轮的都清」**——因为两个**相反**的坑现在共用一份 `SessionState`:
- **必须**清(否则第 N 轮累加第 N-1 轮):`accumulated`、`lastAssistant`、`lastAssistantTotal`、`lastAssistantModel`、`stopReason`。**尤其 `accumulated`——reducer 在每个 `result` 处 `state.accumulated = addUsage(...)`(reduce.ts:573);不清零会把用量重复计进之后每个 `PromptResponse.usage`。**
- **绝不**清(否则消息中段 echo 丢块 → consolidated 文本重复):`streamedBlocks`、`currentStreamMessageId`。它们已由 `handleAssistant` 的 `streamedBlocks=[]`(reduce.ts:455)+ 顶层 `message_start` 清空(reduce.ts:131,`if (topLevel)` 守卫)兜住。
- **从不**清(跨轮):`messageIdToUuid`、`toolUseCache`、`subagentParents`、`contextWindowSize`、`cwd`。
**`reduce.ts` 原样复用 —— golden 测试不动。**

**C4 — rich id index → record ALL ids live.** We stamp `promptUuid` at push, so the user uuid is known
before its echo; assistant uuid + `msg_…` come from the reducer. Replace the assistant-only
`messageIdToUuid` + on-demand `getSessionMessages` backfill with a per-session index:
```ts
interface MessageIndexEntry { acpMessageId: string; uuid: string; role: "user"|"assistant"; promptUuid?: string }
interface MessageIndex { byAcpId: Map<string, MessageIndexEntry>; order: MessageIndexEntry[] }
```
`resumeSessionAt` reads an assistant entry's `uuid`; `rewindFiles` (Phase-4) reads a user entry's
`uuid`. Maintain an **incremental** `assistantUuid: Map<string,string>` projection (written on each
assistant insert) so `resolveRewindUuid(ReadonlyMap<string,string>, id)` keeps its exact signature +
unit test — NOT an O(n)-per-call view over the rich index. **Who writes what (the coherence rule):**
`reduce.ts` keeps writing `state.messageIdToUuid` VERBATIM (assistant `msg_…`→uuid; golden-safe) — the
`assistantUuid` projection IS that map, so the reducer is untouched. The rich `index` is ADDITIVE at the
SESSION layer (never in the reducer): in Phase A it gets user uuids from `getSessionMessages`
(post-turn / on-demand, current model); in Phase C+ from the live raw `SDKUserMessageReplay` echo. So
"reduce.ts verbatim" and "rich index" do not collide — the index is a session-layer superset, the
reducer's map is its assistant projection.

`resumeSessionAt` 读 assistant 条目的 `uuid`;`rewindFiles`(Phase-4)读 user 条目的 `uuid`。**增量**维护一个 `assistantUuid: Map<string,string>` 投影(每次插入 assistant 时写),使 `resolveRewindUuid(ReadonlyMap<string,string>, id)` 保持原签名 + 单测——而非对富索引每次 O(n) 的视图。**谁写什么(一致性规则):** `reduce.ts` 继续**原样**写 `state.messageIdToUuid`(assistant `msg_…`→uuid;golden 安全)——`assistantUuid` 投影**就是**这张 map,故 reducer 不动。富 `index` 在**会话层**增量补充(从不在 reducer 里):Phase A 从 `getSessionMessages` 拿 user uuid(轮后 / 按需,当前模型),Phase C+ 从 live 原始 `SDKUserMessageReplay` echo 拿。所以「reduce.ts 原样」与「富索引」不冲突——索引是会话层超集,reducer 的 map 是它的 assistant 投影。

**C4 —— 富 id 索引 → 实时记录所有 id。** push 时我们自己盖 `promptUuid`,故 user uuid 在其 echo 前就已知;assistant uuid + `msg_…` 来自 reducer。把「只记 assistant 的 `messageIdToUuid` + 按需 `getSessionMessages` 回填」换成一张 per-session 索引(见上)。`resumeSessionAt` 读 assistant 条目的 `uuid`;`rewindFiles`(Phase-4)读 user 条目的 `uuid`。**增量**维护一个 `assistantUuid: Map<string,string>` 投影(每次插入 assistant 时写),使 `resolveRewindUuid(ReadonlyMap<string,string>, id)` 保持原签名 + 单测——而非对富索引每次 O(n) 的视图。

## Consumer correctness — the load-bearing invariants / consumer 正确性:承重不变量

These are where the stock spent its hardest code; an implementer MUST honour them (they are the only
safety net since the live path isn't in-process-coverable — see Test seam):

这些是 stock 最硬的代码所在;实现者**必须**守住(它们是唯一安全网,因为活路径不计入进程内覆盖——见测试缝):

- **Correlation reads the RAW SDK message, NOT reduce()'s output.** Turn activation matches
  `rawMsg.type === "user" && rawMsg.uuid === turn.promptUuid` (the `--replay-user-messages` echo) in
  the consumer, BEFORE/around `reduce()`. Our reducer INTENTIONALLY drops replays (`handleUser` returns
  NONE for `msg.isReplay`, reduce.ts:479–483) — that stays. If an implementer routes correlation
  through `reduce()`'s frames, activation silently never fires. Correlation + the id index both read
  the raw message; the reducer is unchanged.
  **相关性读原始 SDK 消息、不是 reduce() 的输出。** 轮次激活在 consumer 里、在 `reduce()` 之前/周围匹配 `rawMsg.type==="user" && rawMsg.uuid===turn.promptUuid`(`--replay-user-messages` 回显)。我们的 reducer **有意**丢弃 replay(`handleUser` 对 `msg.isReplay` 返回 NONE,reduce.ts:479–483)——保持不变。若实现者把相关性走 `reduce()` 的帧,激活会静默永不触发。相关性 + id 索引都读原始消息;reducer 不动。
- **Settle at `result`, NOT the trailing idle** (for non-cancelled turns) — the reducer already emits
  `settle` at `result` (reduce.ts). The consumer must resolve the active turn's deferred there and keep
  draining (absorbing the later idle); `settleActive` is idempotent.
  **在 `result` settle、不是尾随 idle**(非 cancelled 轮)——reducer 已在 `result` 发 `settle`。consumer 在那里 resolve 活跃轮的 deferred 并继续抽干(吸收之后的 idle);`settleActive` 幂等。
- **Every stream-ending path settles or REJECTS every unsettled deferred.** done / abort / `catch`
  (process death) must each drain all in-flight + queued turns — else a `prompt()` deferred hangs
  forever. On `catch`, classify process death (stock's `processDied` string heuristic,
  acp-agent.ts:2108–2114): process-died → `failAllTurns` + EVICT the session; other stream error → keep
  the husk. Deferreds REJECT (not hang) on death.
  **每个流终止路径都要 settle 或 REJECT 每个未结 deferred。** done / abort / `catch`(进程死亡)各自都要把所有在途 + 排队的轮次清掉——否则某个 `prompt()` deferred 永挂。`catch` 里分类进程死亡(stock 的 `processDied` 字符串启发式,acp-agent.ts:2108–2114):进程死 → `failAllTurns` + **驱逐**会话;其他流错误 → 留 husk。死亡时 deferred **REJECT**(不挂)。
- **Husk guard on every entry** (`prompt`/`cancel`/`load`/`resume`/`fork`): a `queryClosed` session is
  unrevivable → reject with a SESSION_ENDED-style error, never enqueue onto a dead stream.
  **每个入口都查 husk**(`prompt`/`cancel`/`load`/`resume`/`fork`):`queryClosed` 的会话不可复活 → 用 SESSION_ENDED 式错误拒绝,绝不往死流入队。
- **The consumer `while` loop exits ONLY on: done / process-death catch / a `session.quiescing` (or
  eviction) flag.** A bare `cancelController.abort()` only WAKES it (settles the active turn + re-arms +
  `continue`s) — it does NOT terminate. So the abort branch must check `if (session.quiescing || evicted)
  return`, and the in-place-rewind recreation (C1) sets `quiescing` before aborting + clears it after
  `await session.consumer`. Without the flag, "abort + await consumer" DEADLOCKS.
  **consumer 的 `while` 循环只在以下退出:done / 进程死亡 catch / `session.quiescing`(或驱逐)标志。** 裸 `cancelController.abort()` 只**唤醒**它(settle 活跃轮 + 重armed + `continue`)——**不**终止。故 abort 分支必须检查 `if (session.quiescing || evicted) return`,而 in-place rewind 重建(C1)在 abort 前置 `quiescing`、`await session.consumer` 后清。无此标志,「abort + await consumer」会**死锁**。

## File-by-file / 逐文件

The heavy change is `src/session.ts` (the rewrite). `Session` grows: `query`, `input: Pushable`,
`state: SessionState` (one per session), `index: MessageIndex`, `turnQueue/activeTurn`, `consumer`,
`queryClosed`, `cancelled`, `cancelController/forceCancelTimer/abortController`, `resumeAt`,
`fingerprint`, `enableFileCheckpointing`. New internal fns (ported, reducer-adapted):
`createSessionQuery(opts)` (builds Options + `extraArgs:{"replay-user-messages":""}` +
`includePartialMessages` + `await q.initializationResult()` mapping resume-not-found →
`resourceNotFound`); `ensureConsumer` + `runConsumer` (the drain loop: race `query.next()` vs
`cancelController`; per message → record index + `reduce(session.state,msg)` + send via the shared
`applyReduceResult`; `activateTurn`/`ensureActiveTurn`/`settleActive`; settle at the reducer's
`result.settle`, absorbing the trailing idle; process-death reaping in catch); `closeQueryStream`
(husk) + `teardownSession`. Handlers keep ACP signatures: `prompt` husk-guards, stamps+pushes+enqueues
a Turn (first prompt `createSessionQuery({sessionId})` for R1), awaits the deferred; `cancel` ports the
interrupt + 30s force-cancel backstop; `loadSession`/`resumeSession`/`unstable_forkSession` adapt per
C1/C4.

重头在 `src/session.ts`(改写)。`Session` 扩展(见英文字段表)。新增内部函数(移植 + 适配 reducer):`createSessionQuery(opts)`、`ensureConsumer` + `runConsumer`(抽干循环:`query.next()` 与 `cancelController` 竞速;每条消息 → 记索引 + `reduce(session.state,msg)` + 经共享 `applyReduceResult` 发送;`activateTurn`/`ensureActiveTurn`/`settleActive`;在 reducer 的 `result.settle` 处 settle、吸收尾随 idle;catch 里做进程死亡回收);`closeQueryStream`(husk)+ `teardownSession`。handler 保持 ACP 签名:`prompt` 先查 husk,盖 uuid+push+入队 Turn(首个 prompt 用 `createSessionQuery({sessionId})` 保 R1),等 deferred;`cancel` 移植 interrupt + 30s force-cancel 兜底;`loadSession`/`resumeSession`/`unstable_forkSession` 按 C1/C4 适配。

`src/turn.ts`: `driveTurn`'s loop body moves into the consumer; extract a shared
`applyReduceResult(connection, sessionId, state, msg)` reused by the consumer + `replaySessionHistory`;
delete `driveTurn`; keep `extractPromptText` + `createCanUseTool` (built once per session).
`agent.ts`/`serve.ts`: shapes unchanged; **REQUIRED** (not optional — it is load-bearing for this
plan's stated v2-server-foundation goal) add `dispose()` → `teardownSession`-all on `connection.closed`
(`index.ts`'s current `process.exit` is fine for stdio's one-connection-per-process, but WRONG for a
multi-connection server — it would kill other sessions). `reducer/state.ts`: add the allowlist
`resetTurnScratch`; `reduce.ts` unchanged.

`src/turn.ts`:`driveTurn` 的循环体搬进 consumer;抽出共享 `applyReduceResult(...)` 供 consumer + `replaySessionHistory` 复用;删 `driveTurn`;保留 `extractPromptText` + `createCanUseTool`(每会话建一次)。`agent.ts`/`serve.ts`:形状不变;**必须**(非可选——这是本计划自陈的 v2 server 地基目标所要求的)加 `dispose()` → 在 `connection.closed` 时 `teardownSession` 全部会话(`index.ts` 现在的 `process.exit` 对 stdio 单连接够用,但对多连接 server 是错的,会杀掉别的会话)。`reducer/state.ts`:加白名单式 `resetTurnScratch`;`reduce.ts` 不动。

## Phasing — suite green at each step / 阶段:每步都绿

> **STATUS (as-built): A ✅ (`2810205`) · B ✅ (`f96b6f4` prewarm, `bbb5e92` consumer) · C+D ✅ (`dcb2912`) · E deferred.**
> Phase D (in-place rewind via quiesce+recreation) was FOLDED INTO the Phase-C cutover — recreation is a
> prerequisite for a green cutover because in-place rewind is a shipped feature that must not regress
> (see [`phase-c-cutover.md`](phase-c-cutover.md) Decision 5 + the
> round-2/3/4 review logs for the as-built + the MA-coexistence `ExecutionBackend` seam the plan
> predated). 阶段 D(quiesce+重建的 in-place rewind)**并入** Phase-C 切换——recreation 是绿色切换的前置
> (in-place rewind 是不可回归的已交付特性);as-built + MA 共存的 `ExecutionBackend` 接缝见切换文档。

- **A** — index enrichment only (add `MessageIndex` alongside `messageIdToUuid` in the *current* model
  + replay; maintain an incremental assistant-uuid projection so `resolveRewindUuid` keeps its
  `ReadonlyMap<string,string>` signature — see C4). **B** — build the FULL consumer
  (`createSessionQuery` + `Pushable` + `runConsumer`/`ensureConsumer` + turn-correlation + cancel +
  teardown + the message index) AND its COMPLETE programmable-fake contract suite (all the adversarial
  interleavings + usage-non-accretion), test-reachable but NOT yet wired into `prompt` — so the risky
  consumer is PROVEN IN ISOLATION before any cutover (an unused skeleton de-risks nothing). **C** —
  the cutover: switch `prompt`/`cancel` to the consumer, **serialized turns** (D3), move the
  `driveTurn` body into `applyReduceResult`, add the in-process integration test; this is now JUST the
  switch since B proved the consumer. **D** — in-place rewind via quiesce+recreation (C1; update the
  shipped test). **E (deferred)** — full FIFO prompt-queueing + orphan handling + checkpointing opt-in
  + `setModel`/`interrupt`/`rewindFiles` surface.

阶段 **A** 只做索引增强(在当前模型 + 回放里加 `MessageIndex`,并增量维护一个 assistant-uuid 投影,使 `resolveRewindUuid` 保持 `ReadonlyMap<string,string>` 签名——见 C4)。**B** 建**完整** consumer(`createSessionQuery` + `Pushable` + `runConsumer`/`ensureConsumer` + 轮次相关 + cancel + teardown + 消息索引)**及其完整**可编程-fake 契约套件(全部对抗交错 + 用量不累加),测试可达但**尚未**接进 `prompt`——**在切换前把最险的 consumer 隔离验证**(空骨架什么都不防)。**C** 切换:把 `prompt`/`cancel` 切到 consumer、**串行轮次**(D3),把 `driveTurn` 体搬进 `applyReduceResult`,加进程内集成测试;因为 B 已验证 consumer,这一步只是开关。**D** in-place rewind 改 quiesce+重建(C1;更新已交付测试)。**E(推迟)** 全 FIFO prompt-queueing + 孤儿处理 + checkpointing opt-in + `setModel`/`interrupt`/`rewindFiles` 面。

## Test seam — faking the streaming query / 测试缝:伪造流式 query

The new `fakeLongLivedQuery()` consumes `args.prompt` (the `Pushable`) and returns the streaming
`Query` surface (`next()`/async-iterator, `interrupt()`, `close()`, `initializationResult()`, stub
`setModel`). **CRITICAL: it must NOT only emit the happy path** `init→replay→assistant→result` — that
makes the consumer's hard code (the races) pass trivially and is self-consistent, not an oracle. The
fake must be PROGRAMMABLE to emit the ADVERSARIAL interleavings the consumer exists to handle:
echo-AFTER-result, mid-message echo (a `content_block` split around the replay), trailing-idle landing
after the NEXT turn activates, and a post-cancel ORPHAN result (a result with no matching `promptUuid`).
A test that only sees `init→replay→assistant→result` proves nothing about Risk #1/#3.

新 `fakeLongLivedQuery()` 消费 `args.prompt`(那个 `Pushable`),返回流式 `Query` 面(`next()`/async-iterator、`interrupt()`、`close()`、`initializationResult()`、桩 `setModel`)。**关键:它绝不能只发 happy path** `init→replay→assistant→result`——那会让 consumer 最硬的代码(竞态)轻松通过,是自洽、不是 oracle。fake 必须**可编程**地发出 consumer 本就为之存在的**对抗性**交错:result-之后才到的 echo、消息中段 echo(replay 把一个 `content_block` 劈开)、落在下一轮激活之后的尾随 idle、cancel 后的**孤儿** result(没有匹配 `promptUuid` 的 result)。只见 `init→replay→assistant→result` 的测试对 Risk #1/#3 毫无证明力。

Contract tests (against that programmable fake): turn-correlation (two prompts settle independently +
the out-of-order orderings above), cancel (`interrupt`→"cancelled"; backstop fires with a shrunk
grace), husk (post-done prompt rejects SESSION_ENDED), process-death (deferreds REJECT, session
evicted), recreation-rewind, id-index (assistant `msg_…` + user `promptUuid` both resolvable),
**usage non-accretion across turns** (turn 2's `PromptResponse.usage` excludes turn 1 — guards the
`accumulated` reset, C3). `AgentSdk` stays injectable with NO new fns.

契约测试(针对那个可编程 fake):轮次相关(两个 prompt 各自独立 settle + 上述乱序)、cancel(`interrupt`→"cancelled";缩短 grace 后兜底)、husk(done 后 prompt 拒 SESSION_ENDED)、进程死亡(deferred REJECT、会话驱逐)、重建-rewind、id 索引(assistant `msg_…` 与 user `promptUuid` 都可解析)、**跨轮用量不累加**(第 2 轮 `PromptResponse.usage` 不含第 1 轮——守住 `accumulated` 重置,C3)。`AgentSdk` 仍可注入、**无新函数**。

**End-to-end coverage (the smoke test does NOT prompt — fix the claim).** `test/smoke.test.ts` only
does initialize + newSession; it never drives a turn, so it validates nothing about the consumer. Add
a `connection.test.ts`-style IN-PROCESS integration test that drives a `prompt()` (and a cancel)
through the real `serve()` + `ClientSideConnection` over linked pipes, with the programmable fake as
the injected `query` — exercising the full ACP wire + the consumer end-to-end without live `claude`.
(Optionally a gated real-`claude` prompting smoke, but the in-process one is the CI safety net.)

**端到端覆盖(smoke 测试不 prompt——修正这个说法)。** `test/smoke.test.ts` 只做 initialize + newSession,从不驱动一轮,故对 consumer 毫无验证。新增一个 `connection.test.ts` 式**进程内**集成测试:经真实 `serve()` + `ClientSideConnection` 在对接管道上驱动一个 `prompt()`(及一次 cancel),注入的 `query` 用那个可编程 fake——在无 live `claude` 下端到端走完整 ACP 线 + consumer。(可选再加一个 gated 真-`claude` prompt smoke,但进程内这个才是 CI 安全网。)

## Risks / 风险

(All ported-pattern hazards from the stock; the consumer is the riskiest code and is covered ONLY by
the fake-query contract tests — invest there.) 1) Trailing-idle vs settle race — must NOT settle on
idle for non-cancelled turns (the reducer settles at `result`). 2) Mid-message activation —
`resetTurnScratch` must exclude `streamedBlocks`/`currentStreamMessageId`. 3) Wedged consumer (#680) —
`cancelController` race + 30s backstop mandatory or `prompt()` hangs. 4) `cancelController` (wakes
consumer, re-armed) ≠ `abortController` (kills subprocess, teardown only). 5) Husk-guard coverage on
every entry. 6) Process-death reaping. 7) `initializationResult()` failure → `resourceNotFound`.
8) Coverage gap: live-query paths excluded from in-process coverage → the fake-query contract tests
are the safety net. 9) R1: set `options.sessionId` only on the FIRST `createSessionQuery`.

风险(都是从 stock 移植模式带来的;consumer 是最险的代码、只被 fake-query 契约测试覆盖,要重投入):1) 尾随 idle 与 settle 竞争 —— 非 cancelled 轮**不要**在 idle settle(reducer 在 `result` settle)。2) 消息中段激活 —— `resetTurnScratch` 须排除 `streamedBlocks`/`currentStreamMessageId`。3) 卡死 consumer(#680)—— `cancelController` 竞速 + 30s 兜底必须有,否则 `prompt()` 挂起。4) `cancelController`(唤醒 consumer、每次重armed)≠ `abortController`(杀子进程、仅 teardown)。5) 每个入口都要查 husk。6) 进程死亡回收。7) `initializationResult()` 失败 → `resourceNotFound`。8) 覆盖率缺口:活 query 路径不计入进程内覆盖 → fake-query 契约测试是安全网。9) R1:只在**首个** `createSessionQuery` 设 `options.sessionId`。

## Decisions — settled / 已定决策

- **PATH (decided with the user after the holistic review): ship Phase A (rich id index, CURRENT model)
  as its OWN committed increment first — behind the adversarial-review gate, suite-green, delivering
  "record all the ids" with zero coupling — THEN proceed with the full long-lived rewrite B–E.**
  **路径(全面复审后与用户定):先把 Phase A(富 id 索引,当前模型)作为**独立提交**先交付——过对抗复审门、套件绿、零耦合地交付「记录所有 id」——再继续全量长命重写 B–E。**
- **D-C Live-path test gate: a real-`claude` prompt+cancel smoke is REQUIRED (run manually) before the
  Phase-C cutover commit** — the self-authored fake can't catch interleavings nobody scripted; one real
  turn driving the consumer is cheap insurance the fake structurally cannot provide. CI stays fake-only.
  **D-C 活路径测试门:Phase-C cutover 提交前**必须**手动跑一次真-`claude` prompt+cancel smoke**——自编 fake 抓不到没人编排的交错;一次真轮次驱动 consumer 是 fake 结构上给不了的廉价保险。CI 仍只用 fake。
- **D-D In-place rewind respawn ACCEPTED:** SDK-forced (no mid-stream `resumeSessionAt`); a non-regression
  (the old model respawned every prompt). **D-D In-place rewind 重启已接受:** SDK 强制(无中途 `resumeSessionAt`);非回归(旧模型每 prompt 都重启)。
- **D1 Checkpointing:** opt-in / OFF / plumbed-not-wired (`rewindFiles` decoupled from the rewrite).
  **D1 Checkpointing:** opt-in / 关闭 / 铺线不接(`rewindFiles` 与重写解耦)。
- **D2 In-place rewind** = query-recreation at the next prompt's start (C1; the SDK offers no
  mid-stream `resumeSessionAt`; `forkSession({upToMessageId})` is NOT a substitute — it branches).
  **D2 In-place rewind** = 下一个 prompt 开头做 query 重建(C1;SDK 无中途 `resumeSessionAt`;`forkSession({upToMessageId})` 不能替代——它分叉)。
- **D3 Serialize turns now** (R4 `busy` keeps a hard reject); defer full FIFO prompt-queueing + orphan
  handling to Phase E; do NOT advertise `promptQueueing` until then. **R4 migration:** `busy` shifts
  from "loop in flight" to "a turn's deferred unsettled"; fork/load/resume reject while any turn is in
  flight; `cancel` is not busy-gated. The shipped R4 test (which relies on "busy set synchronously
  before the first await") gets REWRITTEN for the new mechanism.
  **D3 现在串行轮次**(R4 `busy` 仍硬拒);全 FIFO prompt-queueing + 孤儿处理推到阶段 E;在那之前不广告 `promptQueueing`。**R4 迁移:** `busy` 从「循环在途」变为「某轮 deferred 未结」;fork/load/resume 在任一轮在途时拒绝;`cancel` 不受 busy 门控。已交付的 R4 测试(依赖「busy 在首个 await 前同步置位」)按新机制**重写**。
- **D4 rewindFiles:** OUT of this plan (Phase-4).  **D4 rewindFiles:** 不在本计划(Phase-4)。
- **D6 Lazy query creation** on first prompt (keeps `newSession` sync, preserves R1, no subprocess for
  never-prompted sessions). **D6 惰性建 query** 于首个 prompt(`newSession` 保持同步、保 R1、未 prompt 的会话不起子进程)。

## Scope honesty / 范围诚实

Decided (user, informed by the round-1 review): take the full rewrite NOW for the v2 foundation. Be
honest that the immediate, in-this-plan payoff is the **foundation** — a live `Query` handle + the
streaming-input model — NOT a new user-visible capability: the id index and in-place rewind are both
back-portable to the current model, and the control methods the live handle unlocks (`interrupt` /
`setModel` / `rewindFiles`) are deferred. The rewrite earns its keep when the FIRST of those (or
server-mode) is built; we do it now to avoid re-deriving the architecture then.

已定(用户在 round-1 复审后决定):现在就做全量重写、作 v2 地基。诚实说明:本计划的**即时** payoff 是**地基**——活 `Query` 句柄 + 流式输入模型——而非新的用户可见能力:id 索引与 in-place rewind 都可背移回当前模型,活句柄解锁的 control method(`interrupt`/`setModel`/`rewindFiles`)都推迟。等其中第一个(或 server 模式)落地,重写才"被消费";现在做是为了那时不必从零重推架构。

## Verification / 验收

`cd claude-acp && bun test` — the programmable-fake CONTRACT tests (incl. the out-of-order
interleavings + usage-non-accretion) AND the new in-process `connection`-style integration test that
drives a real `prompt()`+cancel through `serve()` + `ClientSideConnection` with the fake `query`, AND
the existing golden / neutral-compat / gap-8 tests — all green; `bun run typecheck` + `bun run lint`;
≥80% per-file coverage. NOTE: `smoke.test.ts` only does initialize+newSession (it never prompts) — it
is NOT end-to-end coverage of the consumer; the in-process integration test is. **D-C gate: before the
Phase-C cutover commit, run a manual real-`claude` prompt+cancel once through the long-lived consumer
(isolated namespace + config dir)** — CI stays fake-only, but the cutover does not merge without one
real turn having driven the consumer. Independent adversarial review to consensus before each per-phase
pathspec commit; Phase A ships as its own committed increment first (PATH decision).

`cd claude-acp && bun test` —— 可编程-fake **契约**测试(含乱序交错 + 用量不累加)、新的进程内 `connection` 式集成测试(经 `serve()` + `ClientSideConnection` 用 fake `query` 驱动真 `prompt()`+cancel)、既有 golden / neutral-compat / gap-8 测试,全绿;`bun run typecheck` + `bun run lint`;每文件覆盖率 ≥80%。注意:`smoke.test.ts` 只做 initialize+newSession(从不 prompt)——它**不是** consumer 的端到端覆盖;进程内集成测试才是。**D-C 门:Phase-C cutover 提交前,手动跑一次真-`claude` prompt+cancel 走长命 consumer(隔离 namespace + config dir)**——CI 仍只用 fake,但没有一次真轮次驱动过 consumer,cutover 不合入。每阶段 pathspec 提交前做独立对抗复审至共识;Phase A 先作为独立提交交付(PATH 决策)。
