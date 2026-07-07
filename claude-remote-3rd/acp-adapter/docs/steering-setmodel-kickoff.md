# Kick-off — Phase E: steering + setModel (planning + implementation)

> 文档约定：英文一段 + 中文一段交叉双语。
>
> **Purpose / 用途:** paste the fenced block below into a FRESH, context-free Claude Code session to plan + implement Phase E. The spec is finalized and adversarially reviewed to consensus; this hands the SPEC → PLAN → EXEC baton off (the brainstorming session that produced the spec ran out of context budget). 把下面 fenced 块粘进全新会话来 plan + 实施 Phase E;spec 已定稿并对抗复审至共识,这里交接 spec→plan→exec 接力棒。

## State / 当前状态

**Phase E is at the SPEC-DONE / PLAN-NOT-STARTED gate.** The long-lived-query refactor (B/C/D) shipped (`dcb2912`); a WS/HTTP server front-end is being built in PARALLEL by another session (Phases 1-3 committed, Phase 3+ possibly still active — coordinate on shared files). Phase E adds two capabilities the live `Query` handle + streaming input unlock.
**Phase E 在「spec 完成 / plan 未开始」门。** long-lived-query(B/C/D)已交付;WS/HTTP server 前端由**另一会话并行**开发(Phase 1-3 已提交、可能仍在途——共享文件须协调)。

**Read, in order:**
1. [`steering-setmodel-spec.md`](steering-setmodel-spec.md) — the SPEC (what & why + acceptance + DE-1..DE-5 + the "Review corrections — round 2" section RC-1..RC-7 + "Open decisions for planning"). **This is your spec.**
2. [`steering-setmodel-spec-review-2026-07-07.md`](steering-setmodel-spec-review-2026-07-07.md) — the round-1 author self-review (context on how the spec evolved).
3. `scenarios/steer-poc*.ts` — the 3 real-`claude` PoCs the behavioral claims rest on (steer/FIFO/ordering). Re-runnable under `CLAUDE_CONFIG_DIR=<isolated>` for the D-E gate.
4. The long-lived-query as-built ([`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md)) + the consumer (`src/consumer.ts`) + `src/session.ts` — the code you extend.

## The 5 PLAN MUST-FIXES (from the round-2 adversarial review — the plan MUST encode these, not leave them to the implementer) / 5 个计划 must-fix

- **RC-1** The real within-connection reject is `session.ts` `enter()` (throws "session busy" synchronously BEFORE `runtime.submit`), NOT the shadowed consumer D3 gate. Relax `enter()` for **prompt-vs-prompt only** (2nd prompt while a turn is in flight → steer/push); **fork/resume/rewind-while-busy still reject** (keep `session.test.ts:409` green — likely split a prompt-gate vs a control-op-gate).
- **RC-2** `markActive`/`session.busy` are per-`prompt()`-`finally` — structurally cannot span a steer (two concurrent `prompt()` calls; the first's finally marks the session idle mid-steer → eviction). Drive `busy`/`markActive` off a **session-span** (ref-count concurrent prompts, or `runtime.isBusy()`), e.g. `finally { if (!runtime.isBusy()) markActive(false) }`.
- **RC-4** Steering invalidates `recreateQuery`'s quiescing invariant (`consumer.ts:~292` exits WITHOUT settling the active turn, justified by a now-FALSE "D3 guarantees no active turn" comment). The quiescing/recreation path MUST settle (or hand off) an active turn; fix the stale comment; define steer-during-recreation (drain/reject the queue first, or disallow steer mid-recreation).
- **RC-5** Supersede-by-steer must settle the previous turn `cancelled`+`_meta.claudeCode.steered` **WITHOUT** bumping `pendingOrphanResults` (unlike user-cancel, a steered turn has NO later result of its own — the single result belongs to turn-2; expecting an orphan eats turn-2's result → hang).
- **RC-6** setModel surface: the ACP config-option surface is **@experimental/UNSTABLE** (`@agentclientprotocol/sdk@1.0.0`), method string **`session/set_config_option`**; `SessionConfigOptionsCapabilities` has only `boolean?` (no `select?`), so a "model" `SessionConfigSelect` can't be cleanly capability-gated (gate on the capability object's presence, accept neutral clients may not model it). Late advertisement (A2 option a) is protocol-supported via `ConfigOptionUpdate`.
- **RC-7** (client-guidance note) usage_update `used` dips-then-climbs on a steer after `resetTurnScratch`; merged usage is correct.

## Open decisions the planner settles (with the user) / 规划待决(与用户定)

- **RC-1 gate split** — one prompt-gate + one control-op-gate, or a single gate with a mode param.
- **A2** availableModels advertisement timing — lean (a) advertise-after-first-init via `ConfigOptionUpdate`.
- **B3** setModel before first prompt (hold-pending vs reject) + mid-turn semantics.
- **B4** a FORCED interrupt-and-redirect entry (`_meta.claudeCode.interrupt:true` → `query.interrupt()` then push, "stop NOW") — IN Phase E or a follow-up?
- **A1** the multi-turn turn-state machine (`queued→active→settled(end_turn|cancelled|steered)`; result has one owner; orphan = ownerless result) — DEFINE it FIRST in the plan; treat the Phase-B orphan core as a **rewrite candidate**, not a patch.

## Settled decisions (do not relitigate) / 已定决策

DE-1 busy→push/steer (within owning connection). DE-2 superseded turn settles wire `cancelled` + `_meta.claudeCode.steered` (NOT a non-standard `stopReason` — ACP `StopReason` is a closed zod enum). DE-3 setModel via the config-option surface (with RC-6 caveats). DE-4 rewindFiles + checkpointing OUT. DE-5(corrected)/RC-1 above.

## Behavioral facts (PoC-proven, real `claude` 2.1.201) / 已证行为事实

- Push a 2nd user message onto the live input while a turn runs: **atomic turn → FIFO** (2nd echo AFTER result-1, 2 results, PoC #3); **tool-using turn → true mid-turn steer** (2nd echo BEFORE result-1, injected at a tool boundary, 1 merged result, PoC #2). SAME mechanism (push, never reject); `claude` decides.
- The distinguisher is echo-vs-result ordering: a later echo arriving while an earlier turn is active+unsettled ⟹ steer.

## Workflow / 工作流

- **spec → plan (invoke `writing-plans`) → exec.** The spec is done; produce a TDD implementation plan encoding the 5 must-fixes + the A1 state machine, phased suite-green.
- **Per-phase INDEPENDENT adversarial review to consensus** (design + code + non-vacuous tests via mutation probes) BEFORE each pathspec commit.
- **Test seam:** the programmable fake (`test/consumer.test.ts` `FakeQuery`) must replay the REAL steer framing (assistant + tool_use + tool_result THEN steer echo THEN one result — PoC #2 shape), or it is self-consistent, not an oracle. **D-E real-`claude` gate** (like D-C, `scenarios/steer-poc*.ts` seeds) before the steer cutover commit: one real steer (tool-turn, 1 merged result + earlier prompt cancelled+steered) + one real FIFO (atomic, 2 results). NOT in CI.
- **SHARED-REPO git:** stage ONLY your own `claude-remote-3rd/acp-adapter/` paths with explicit pathspec; NEVER `git add -A`; verify `git diff --cached --name-status`; conventional commits via `git commit -F`. **A parallel session is actively building server mode (server Phase 3+) on `session.ts`/`consumer.ts` — coordinate on these shared hot files** (announce edits, small green increments, don't clobber their WIP).
- Keep each phase green: `bun test` (exit 0 — per-file coverage ≥80% is enforced by `bunfig.toml`), `bun run typecheck`, `bun run lint`; `reduce.ts` verbatim.

---

## Paste-ready kick-off prompt / 可粘贴 kick-off

```text
You are implementing Phase E (steering + setModel) of the `claude-acp` subproject in
/home/xp/src/neighbors/claude-remote-3rd/acp-adapter — a SHARED, multi-session, Bun-native git
repo (a parallel session is actively building the WS/HTTP server front-end on the SAME hot files
session.ts/consumer.ts — coordinate, honour the SHARED-REPO git discipline). Run bun/git/tsc from
claude-remote-3rd/acp-adapter/.

The spec is DONE + adversarially reviewed to consensus. Your job: SPEC → PLAN (invoke the
writing-plans skill) → EXEC, TDD, suite-green per phase, per-phase independent adversarial review.

READ IN ORDER:
  1. docs/steering-setmodel-spec.md — THE SPEC (DE-1..DE-5 + "Review corrections — round 2"
     RC-1..RC-7 + "Open decisions for planning"). Follow it.
  2. docs/steering-setmodel-spec-review-2026-07-07.md — the author self-review (context).
  3. scenarios/steer-poc{,2,3}.ts — the 3 real-claude PoCs (behavioral facts + D-E seeds).
  4. src/consumer.ts + src/session.ts + docs/long-lived-query-phase-c-cutover.md — the code/as-built.

THE 5 PLAN MUST-FIXES (encode in the PLAN, do not leave to the implementer):
  RC-1 the real reject is session.ts enter() (not the shadowed consumer D3) — relax it for
       prompt-vs-prompt ONLY, keep fork/resume/rewind-while-busy rejecting (session.test.ts:409 green).
  RC-2 markActive/session.busy are per-prompt() finally — drive off a session-span (runtime.isBusy())
       so a steered session stays markActive.
  RC-4 recreateQuery's quiescing "no active turn" invariant is now FALSE — settle the active turn +
       define steer-during-recreation + fix the stale comment.
  RC-5 supersede-by-steer settles cancelled+_meta.steered WITHOUT bumping pendingOrphanResults.
  RC-6 setModel: @experimental config-option surface, method session/set_config_option, no select cap.

PLAN FIRST: define the multi-turn turn-state machine (A1) — queued→active→settled(end_turn|cancelled|
steered), one owner per result, orphan = ownerless result — and treat the Phase-B orphan core as a
REWRITE candidate. Settle the open decisions (RC-1 gate split, A2 advertisement timing, B3 setModel
timing, B4 forced-interrupt in/out) WITH THE USER before ExitPlanMode.

WIRE CONTRACT (DE-2, verified): the superseded turn settles standard stopReason "cancelled" +
_meta.claudeCode.steered (ACP StopReason is a closed zod enum — no "steered" wire value).

GATES: bun test exit 0 (per-file coverage ≥80%, bunfig-enforced) + typecheck + lint per phase;
reduce.ts verbatim; the fake must replay the real steer framing (PoC #2 shape) not a happy path;
the D-E real-claude gate (one steer + one FIFO) before the steer cutover commit; per-phase
independent adversarial review to consensus; pathspec-only commits, coordinate on session.ts/
consumer.ts with the active server session.
```
