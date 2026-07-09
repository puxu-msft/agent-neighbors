# Phase E — steering + setModel (as-built)

> 文档约定：英文一段 + 中文一段交叉双语。这是 Phase E 的**常驻活文档**（当前如何/为什么），非一次性 spec/plan。设计与规划见 [`spec.md`](spec.md)（spec）、[`plan.md`](plan.md)（含 D-E 真门结果）;本文档反映最终实现（8 个任务 T1-T8，commits `f8335eb`..`8c6c441`），随代码演进更新。
>
> This is the LIVING doc for Phase E (current how/why). Spec + plan (with the D-E gate result) are the design/planning records; this reflects the shipped implementation (T1-T8) and evolves with the code.

## What shipped / 交付了什么

Phase E turns two affordances the long-lived `Query` handle unlocked into user-visible capabilities:
Phase E 把长命 `Query` 句柄解锁的两项能力变成用户可见特性:

1. **In-flight steering / queueing.** A `session/prompt` that arrives while a turn is in flight is **pushed onto the live input**, not rejected. Real `claude` then decides: a **tool-using turn** is steered mid-boundary (the earlier turn is superseded — settles wire `stopReason: "cancelled"` + `_meta.claudeCode.steered`, one merged `result` belongs to the follow-up); an **atomic turn** sequences the follow-up as a separate next turn (FIFO, two `result`s).
   轮次在飞时到达的 `session/prompt` **推入活输入**、不拒绝;真 `claude` 决定:**tool 轮**被中途 steer(前一轮被取代——settle `cancelled` + `_meta.steered`,合并 result 归后续轮);**原子轮**把后续作为独立下一轮排队(FIFO,两个 result)。
2. **setModel.** A client switches the model mid-session via the ACP `session/set_config_option` "model" config option (late-advertised after the first query initializes).
   客户端经 ACP `session/set_config_option` 的 "model" 配置项会话中途切模型(首个 query init 后晚广告)。
3. **Forced interrupt-and-redirect.** `_meta.claudeCode.interrupt: true` on a 2nd prompt interrupts the current turn NOW (don't wait for a tool boundary) then runs the new prompt — a plain user-cancel, NOT a steer.
   第 2 个 prompt 带 `_meta.claudeCode.interrupt:true` 立即打断当前轮(不等 tool 边界)再跑新 prompt——普通 user-cancel,非 steer。

## The multi-turn turn-state machine (A1) / 多轮 turn 状态机

The consumer ([`src/consumer.ts`](../../src/consumer.ts)) drives an explicit turn-state machine. Each `Turn` has `state: "queued" | "active" | "settled"`:
- **queued** — pushed onto the live input, echo not yet seen (or seen while another turn is active).
- **active** — its `--replay-user-messages` echo arrived; it owns the output. **At most one active turn.**
- **settled** — its deferred resolved/rejected; removed from `turnQueue`.

**Invariants:** a `result` has exactly one owner (the active turn); an **orphan** is a `result` with no owner (skip + scrub so its usage can't leak). The **distinguisher** (PoC-proven, real-claude verified via the D-E gate): a later turn's echo arriving while an earlier turn is active-unsettled ⟺ steer; strictly after the earlier turn's `result` ⟺ FIFO. This rests on the SDK's single ordered stream (RC-3).

consumer 驱动显式 turn 状态机;一个 result 恰一 owner,orphan=无 owner 的 result;判别子(echo 与 result 先后)依赖 SDK 单条有序流。

## `settleSteered` — the orphan rewrite (RC-5) / orphan 核心重写

When a new echo activates a turn while a DIFFERENT turn is active, `activateTurn` calls `settleSteered(superseded, superseder)` FIRST, then activates the new turn. `settleSteered` settles the superseded turn `cancelled` + `_meta.claudeCode.steered` (linking the superseder's `promptUuid`) with **no usage**, and — crucially — **does NOT bump `pendingOrphanResults`** (RC-5): a steered turn has NO later result of its own (the single merged `result` belongs to the superseder), so expecting an orphan would eat the superseder's real result → a hang. It also does not `resetTurnScratch` (a steered turn emitted no `result`, so it contributed nothing to `state.accumulated`; the next `activateTurn` resets the scratch).

被取代轮 settle `cancelled`+`_meta.steered`、不报 usage、**绝不** bump orphan(steered 轮无自己的 result)。

## Orphan bookkeeping across four settle paths / orphan 记账四路径

`pendingOrphanResults` / `cancelled` / `cancelledResultSeen` are shared by four paths; they stay self-consistent (merged-state review confirmed):

| Path | Bumps orphan? | Why |
|---|---|---|
| **steer-supersede** (`settleSteered`) | NO | the merged `result` belongs to the superseder; a steered turn has no result of its own |
| **user-cancel of an active turn** (idle branch, `expectOrphanIfUnconsumed`) | YES | the SDK winds the interrupted turn down + emits its own trailing `result` |
| **cancel a queued turn** (`cancel()` HIGH-3) | YES | its pushed input still runs FIFO and emits an orphan `result` |
| **forced interrupt** (`submit({interrupt})`) | queued-cancel bumps + active goes through the idle branch | same machinery as user-cancel/cancel-queued |

`activateTurn` resets all three counters when a live turn activates (every prior FIFO orphan has arrived by then). `recreateQuery` (in-place rewind) resets them explicitly before the fresh stream (fresh stream = fresh accounting — R1). Every settle site has a `settled` idempotency guard → no double-settle.

## The gate split (RC-1/RC-2) / 门拆分

`session.ts`'s `enter()` is split by op kind (returns a release closure):
- **prompt** (plain `session/prompt`): long-lived → rejected only by a control op (`controlBusy`); a 2nd prompt while a turn runs is NOT rejected (it steers). MA (per-turn, no steer) also rejects on `promptPending`. `promptPending` is a **synchronous counter** set before any await (incl. `admitSpawn`) — it closes the RC-1 race window where the turn isn't pushed yet and `runtime.isBusy()` is still false.
- **control** (load/resume/fork + a **rewind-armed prompt**): exclusive — rejects on `controlBusy || promptPending>0 || runtime.isBusy()`. Modeling a rewind-armed prompt as `control` closes the RC-4 window (no concurrent steer can push onto the input mid-recreation).
- **setModel** (`session/set_config_option`): its own `configBusy` gate — serializes concurrent setModels only, NEVER rejects on `runtime.isBusy()` (B3: a mid-turn model switch is legal, takes effect on the next turn).

**RC-2:** `markActive(false)` is driven by session span (`if (!runtime.isBusy())`), not per-`prompt()`-finally — so under a steer (two concurrent prompts) the first to finish doesn't mark the session idle while the other turn is still in flight (which would make it an eviction victim).

## setModel — single source of truth / 单一真相源

- **`currentModel`** (in the runtime, `consumer.ts`) is the ONLY source of truth. `setModel` updates it on BOTH paths (held-pending before the first query; delegated to `query.setModel` with a live query) so a recreation (in-place rewind) resumes with the last-known model, never a stale value. A husk (`queryClosed`) rejects. Passed as `options.model` at every `createQuery`.
- **`session.configModel`** (in the manager) is a wire-echo + pre-spawn seed only — it seeds `currentModel` at `ensureRuntime` if set before the first prompt, and echoes the current selection in the `SetSessionConfigOptionResponse`.
- **Late advertisement (A2):** the model list is known only after the first spawn (D6 defers the spawn to the first prompt), so the manager advertises the "model" config option via a `config_option_update` notification once the first query initializes — gated on the client having advertised `session.configOptions` support (`noteClientCapabilities`, recorded at `initialize`). A neutral client never receives it. The advertisement fires once per runtime (a dedicated `modelsForwarded` flag, decoupled from `firstCreate` so adopted/resumed/forked sessions advertise too; a recreation does not re-advertise).

## Wire contract (client-facing) / 客户端 wire 契约

- **Superseded turn** settles standard `stopReason: "cancelled"` (ACP `StopReason` is a closed zod enum — no "steered" wire value) + `PromptResponse._meta.claudeCode.steered = { steered: true; byPromptUuid?; bySessionMessageId? }`. Decode with `decodeSteered(response)` / `isSteeredResponse(response)` (exported from the package). A neutral client sees a valid `"cancelled"`.
- **B1 (accepted wart):** the SAME client action (a 2nd prompt while busy) settles prompt-1 as `end_turn` (FIFO/atomic turn) OR `cancelled`+steered (merge/tool turn) depending on whether `claude` was mid-tool — the client cannot predict which; handle both.
- **B2 (accepted wart):** merged usage is attributed to the turn that owns the `result` (the superseder); the superseded turn reports no usage.
- **RC-7 (display artifact):** after a steer's mid-turn `resetTurnScratch`, `usage_update`'s `used` dips-then-climbs; the merged usage is correct.
- **Forced interrupt** (`_meta.claudeCode.interrupt: true`) cancels the current turn immediately (settles `cancelled`, a plain user-cancel — NOT steered).

## Verification / 验证

- **Contract tests** (`test/consumer.test.ts`, `test/session.test.ts`): the programmable fake replays the real steer framing (PoC #2 shape: assistant + tool_use + tool_result → steer echo → one result); steer/FIFO/cancel×steer/process-death-mid-steer/forced-interrupt/recreation interleavings; setModel + gate-split contract.
- **D-E real-`claude` gate** (`scenarios/steer-de-gate.ts`, NOT in CI): a tool-turn steer + an atomic-turn FIFO + a cancel×redirect observation. **PASSED** against claude 2.1.186 (result recorded in [`plan.md`](plan.md)). *(That scenario has since been retired: its tool-steer branch A is now Gate A's billed steering stage in `test/smoke.test.ts`; branch B/C interleave logic is covered deterministically by `test/consumer.test.ts` — see [`../../scenarios/README.md`](../../scenarios/README.md) + the E2E entry in [`../deferred-backlog.md`](../deferred-backlog.md).)*
- Gates: `bun test` exit 0 (per-file coverage ≥80%), `bun run typecheck`, `bun run lint`; `src/reducer/reduce.ts` verbatim.
