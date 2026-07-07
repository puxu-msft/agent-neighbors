# Governance middleware pipeline + telemetry — Implementation Plan

> **STATUS: SHIPPED (2026-07-07).** All 4 phases implemented, each with an independent adversarial code review to consensus before commit; full suite 379 green. As-built file-by-file + the §6 config-semantics decision + known limitations are recorded in the design's [§12 As-built](../governance-pipeline-telemetry-design.md#12-as-built--what-shipped--已实现现状). This doc is retained as the implementation record.
>
> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Design-of-record:** [`../governance-pipeline-telemetry-design.md`](../governance-pipeline-telemetry-design.md) (consensus at `fe2201d`, 2 adversarial rounds; §10/§11 = the review records). That doc is the spec; this plan is the *how*. Section refs below (§2/§4/§5…) point into it.

**Goal:** Add a general, async, capability-tiered middleware pipeline to the ACP adapter, with a telemetry stage that emits one content-free per-turn record to an OTEL-metrics + OTLP-log sink (and an HTTP/NDJSON sink), fail-open, flush-on-shutdown, operator-locked config — with ZERO behaviour change when telemetry is off.

**Architecture:** Two seams (§2). **Seam A** = an egress/control decorator wrapping `TurnConnection` (`onFrame` transform + `onPermissionRequest` decide), installed where the agent is built — the reducer/consumer stay unaware. **Seam B** = a narrow, optional, default-absent lifecycle-emit in the session-manager's `prompt` (`onTurnStart` before, `onTurnSettle` in a `try/finally` so error turns still fire), delivering a manager-level `TurnOutcome` (NOT the ACP `PromptResponse`) that carries cost/model/numTurns. Telemetry is an `observe` persister on a persist bus; the sink buffers + fails open.

**Tech Stack:** TypeScript on Bun; `bun test` (node:test-compatible); `@opentelemetry/exporter-metrics-otlp-http` + `@opentelemetry/exporter-logs-otlp-http` + `@opentelemetry/sdk-metrics` + `@opentelemetry/sdk-logs` + `@opentelemetry/api` / `api-logs` for the OTLP wire (battle-tested-over-hand-rolled). `Bun.serve` for the fake-collector integration tests.

## Global Constraints

- **Runtime:** Bun. Run all `bun` / `git` / `tsc` from `claude-remote-3rd/acp-adapter/`.
- **Prefer async/await** throughout; all pipeline hooks return `Promise` (§3). No `.then` chains where `await` reads cleaner.
- **reduce.ts FRAME OUTPUT is verbatim** — golden / neutral-compat / gap-8 tests stay green byte-for-byte. Only the `settle` struct + the `SdkResultMessage` type grow (§4, §7). `usageFrames(...)` is untouched.
- **Settle-test blast radius is SIX strict `toEqual` assertions, not five** (design §7 undercounts — it lists the 5 in `reducer.test.ts` lines ~29,46,96,186,290 but omits the 6th: `test/turn.test.ts:68`, the `driveTurn` settle). ALL SIX must be updated when the settle grows fields. Do NOT claim "stays green" for these.
- **Pipeline injection is optional / default-absent** → stdio agent + every existing suite show ZERO behaviour change when no telemetry is configured (proven by a dedicated test + the untouched existing suites).
- **battle-tested-over-hand-rolled:** use the OTEL SDK exporters; do NOT hand-roll the OTLP wire. Pin latest stable: `@opentelemetry/exporter-metrics-otlp-http@0.220.0`, `@opentelemetry/exporter-logs-otlp-http@0.220.0`, `@opentelemetry/sdk-metrics@2.9.0`, `@opentelemetry/sdk-logs@0.220.0`, `@opentelemetry/api@^1.9.0`, `@opentelemetry/api-logs@0.220.0`. (Verify at install; bump to newest stable if these have moved.)
- **Content-free is STRUCTURAL** (§9): closed `TurnRecord` type + a NEGATIVE test (adding a content field fails to compile / fails a runtime test) + a KEY-WHITELIST serializer at the sink boundary (unknown keys dropped, not shipped).
- **Config operator-locked, env-only** (§6): `CLAUDE_ACP_TELEMETRY[_*]`; fail-closed at startup if enabled with no/invalid endpoint (`serverConfigError`-style validator).
- **SHARED-REPO GIT:** stage ONLY your own `acp-adapter/` paths with an explicit pathspec (`git add -- <paths>`). NEVER `git add -A` / `.` / `-am`. Verify `git diff --cached --name-status` is your files only before each commit. Conventional commits via `git commit -F <file>`.
- **Coverage:** `bun test` + `bun run typecheck` + `bun run lint` green; ≥80% per-file coverage. New I/O shells that in-process coverage can't see (the sink's real network flusher, the front-end wiring) get added to `bunfig.toml`'s `coveragePathIgnorePatterns` with a one-line justification, exactly as the existing shells are — the testable LOGIC (buffer, whitelist, config, record-build) stays covered.

## ⚠️ Pre-flight coordination (SHARED WORKTREE)

At plan-write time, `src/consumer.ts` (+13) and `src/session.ts` (+100) are **dirty** — a peer is mid-implementing **Phase E steering (T3)**, which overlaps this plan's P1 (consumer settle sites) and P2 (session-manager Seam B) targets. My P1 *core* files (`reduce.ts`, `turn.ts`, `types.ts`, `config.ts`, `reducer.test.ts`, `turn.test.ts`, `consumer.test.ts`) are clean.

**Before starting P1/P2 implementation** (not planning): coordinate with the peer (intercom `send` the exact files/regions you will touch in `consumer.ts` + `session.ts`, confirm zero-overlap or serialize). If they hold `consumer.ts`/`session.ts`, either (a) wait for their commit, or (b) use the `git-preference:avoiding-shared-worktree-conflicts` filtered-patch recipe to commit only your own hunks. Re-verify `git diff --cached --name-status` before every commit.

---

## File Structure

**New files (this plan creates):**

| File | Responsibility |
|---|---|
| `src/pipeline/types.ts` | `Capability`, `MiddlewareStage`, `TurnContext`, `TurnOutcome`, `Pipeline` interfaces (§3/§4). The shared vocabulary; no logic. |
| `src/pipeline/pipeline.ts` | `createPipeline(stages, opts)` → the ordered async runner: `onTurnStart`/`onTurnSettle`/`onFrame`/`onPermissionRequest` with capability-tier ordering, fail-policy, per-stage timeout, persist bus. Zero-cost sentinel (`emptyPipeline`). |
| `src/pipeline/connection.ts` | `wrapConnection(conn, pipeline, ctx)` → the Seam-A egress/control decorator over `TurnConnection` (frame transform + tool tally + ttft + permission decide). |
| `src/pipeline/telemetry.ts` | The telemetry `observe` stage: `createTelemetryStage(sink)` — builds a `TurnRecord` from `(ctx, outcome)` at `onTurnSettle`, calls `sink.emit`. |
| `src/pipeline/record.ts` | `TurnRecord` (closed type) + `serializeTurnRecord(rec)` KEY-WHITELIST serializer (§9). |
| `src/pipeline/sink.ts` | `TelemetrySink` interface + `createBufferedSink(exporter, opts)`: bounded ring buffer, drop-oldest-counted, background flusher, `emit` never throws/awaits, `flush()`. |
| `src/pipeline/otel-sink.ts` | The OTEL exporter sink (metrics for counters + OTLP log for the per-turn event, §5). I/O shell → coverage-excluded; driven by the fake-collector integration test. |
| `src/pipeline/http-sink.ts` | The HTTP/NDJSON sink (batch-POST, bearer, HTTPS-required). I/O shell → coverage-excluded; driven by the fake-collector test. |
| `src/pipeline/config.ts` | `TelemetryConfig` + `readTelemetryConfig(env)` + `telemetryConfigError(cfg)` validator (§6). |
| `src/pipeline/index.ts` | `buildTelemetryPipeline(cfg)` → assembles config → sink → stage → pipeline (+ the flush handle); the one entry the front-ends call. |
| `test/pipeline.test.ts` | Pipeline unit: ordering, fail-policy, timeout, zero-cost, scratch isolation. |
| `test/pipeline-connection.test.ts` | Seam-A decorator: frame transform, tool tally, ttft pin, permission decide/short-circuit; pass-through when observe-only. |
| `test/telemetry-stage.test.ts` | Stage → exact `TurnRecord`; content-free NEGATIVE test; cancelled/error record (usage absent). |
| `test/telemetry-record.test.ts` | Whitelist serializer drops unknown keys; keeps known keys. |
| `test/telemetry-sink.test.ts` | Buffer: bounded, drop-oldest-counted, fail-open, flush drains. |
| `test/telemetry-config.test.ts` | Config parse + validator (off/server/all; missing endpoint fail-closed; HTTPS-required). |
| `test/telemetry-integration.test.ts` | Fake `Bun.serve` collector: prompt-through-server → record received; off → zero traffic; dead collector → turn still settles; flush-on-shutdown. |

**Modified files:**

| File | Change |
|---|---|
| `src/reducer/types.ts` | Add `num_turns?` to `SdkResultMessage`; grow `TurnSettle` with `costUsd?`/`model?`/`numTurns?` (all optional → back-compat). |
| `src/reducer/reduce.ts` | `handleResult`: bundle `costUsd`/`model`/`numTurns` into the returned `settle`. **Frames verbatim.** |
| `src/turn.ts` | `driveTurn` returns the widened `TurnSettle` (already does — it just carries more fields now). Add a `TurnOutcome`-shaped return note. |
| `src/consumer.ts` | Widen `SessionRuntime.submit` to resolve a `TurnOutcome`; thread cost/model/numTurns through every `settleActive`/`boundarySettle` site (§4). |
| `src/session.ts` | `prompt` = Seam B: optional `pipeline` in `ServerHooks`; `onTurnStart` before + `onTurnSettle` in a `finally` with a synthesized error `TurnOutcome`; wrap `connection` with Seam A when a pipeline is present. Return the `PromptResponse` subset to ACP. |
| `src/agent.ts` | Thread an optional `pipeline` through `createAgent` (default-absent). |
| `src/frontend/server.ts` | Build the telemetry pipeline from config; inject into `createAgent`; return a flush handle up to `runServer`; wire `flush()` into the SIGTERM/SIGINT shutdown BEFORE `process.exit`. |
| `src/frontend/stdio.ts` | Same: build pipeline (opt-in), wire `flush()` into the exit path. |
| `src/config.ts` | Likely UNCHANGED — the telemetry validator lives in `src/pipeline/config.ts` and enforcement is in the front-ends (P4.5 Step 0), mirroring `serverConfigError`'s pattern. Touch only if a shared helper is genuinely reused. |
| `package.json` | Add the pinned OTEL deps. |
| `bunfig.toml` | Add the new I/O-shell sinks to `coveragePathIgnorePatterns`. |
| `test/reducer.test.ts` | Update the 5 strict settle `toEqual` assertions (lines ~29,46,96,186,290) to include the new fields. |
| `test/turn.test.ts` | Update the 6th strict settle `toEqual` (line ~68). |
| `test/consumer.test.ts` | Assert the widened `submit` outcome carries cost/model on the primary long-lived path. |

---

## Phase P1 — TurnOutcome delivery-channel refactor + settle extension

**Goal:** A pure, behaviour-preserving refactor: the settle/outcome grows `costUsd`/`model`/`numTurns`, delivered all the way through the long-lived `submit` path (not just `driveTurn`). Provable by the existing tests (updated for the exact fields). NO pipeline yet.

**Why first:** §4 round-2 proved that "just add a field to `TurnSettle`" is insufficient — the long-lived consumer discards everything but `{stopReason, usage}` at every settle site. This phase fixes the *plumbing* so P2's Seam B has real data to emit. It touches no new subsystem, so the existing suite is the oracle.

### Task 1.1: Grow `SdkResultMessage` + `TurnSettle`, define `TurnOutcome`

**Files:**
- Modify: `src/reducer/types.ts`

**Interfaces:**
- Produces: `SdkResultMessage.num_turns?: number`; `TurnSettle { stopReason; usage: ResponseUsage; costUsd?: number; model?: string; numTurns?: number }`; `TurnOutcome` (manager-level, `usage` OPTIONAL).

- [ ] **Step 1: Add `num_turns` to `SdkResultMessage`** — in `src/reducer/types.ts`, in the `SdkResultMessage` interface (after `total_cost_usd?`):

```ts
  total_cost_usd?: number;
  /** Turn count the SDK reports at the result (§4 R2-3: numTurns rides the settle
   *  channel, NOT a frame). Read by handleResult into the settle. */
  num_turns?: number;
```

- [ ] **Step 2: Grow `TurnSettle`** — replace the `TurnSettle` interface:

```ts
/** Emitted once at end of turn (settles the session/prompt response). The three
 *  metadata fields (§4) ride the settle channel for the telemetry stage; the ACP
 *  PromptResponse returned to the client keeps only the {stopReason, usage} subset. */
export interface TurnSettle {
  stopReason: string;
  usage: ResponseUsage;
  /** Ungated turn cost (USD) from result.total_cost_usd — for telemetry (§4). */
  costUsd?: number;
  /** The turn's model id (state.lastAssistantModel) — for telemetry (§4). */
  model?: string;
  /** Turn count from result.num_turns — for telemetry (§4). */
  numTurns?: number;
}
```

- [ ] **Step 3: Define `TurnOutcome`** — add after `TurnSettle`:

```ts
/** The manager-level per-turn outcome delivered to Seam B (§2/§4). Distinct from the
 *  ACP PromptResponse: `usage` is OPTIONAL (cancelled/error/husk turns carry none,
 *  R2-2), and it carries cost/model/numTurns. A thrown turn is delivered as a
 *  SYNTHESIZED outcome ({ stopReason: "error", errorKind, no usage }). */
export interface TurnOutcome {
  stopReason: string;
  usage?: ResponseUsage;
  costUsd?: number;
  model?: string;
  numTurns?: number;
  retries?: number;
  /** Set only on a synthesized error outcome (Seam B's finally): the error class. */
  errorKind?: string;
}
```

- [ ] **Step 4: Verify typecheck** — Run: `bun run typecheck`
  Expected: PASS (all new fields optional → no existing call site breaks).

- [ ] **Step 5: Commit**

```bash
git add -- src/reducer/types.ts
git commit -F .git-commit-msg-p1t1
```
(commit message: `feat(acp-adapter): P1.1 — grow TurnSettle + define TurnOutcome (telemetry channel)`)

### Task 1.2: `handleResult` bundles cost/model/numTurns into the settle

**Files:**
- Modify: `src/reducer/reduce.ts:572-588` (`handleResult`)
- Test: `test/reducer.test.ts`, `test/turn.test.ts` (settle assertions)

**Interfaces:**
- Consumes: `TurnSettle` (widened, Task 1.1).
- Produces: `handleResult` returns `settle` with `costUsd`/`model`/`numTurns` populated. **Frames unchanged.**

- [ ] **Step 1: Write the failing test** — in `test/reducer.test.ts`, add to the `simple-turn` describe block a new assertion that the settle now carries cost/model/numTurns (real fixture values: cost `0.021598`, model `claude-opus-4-8[1m]`, num_turns `1`):

```ts
  it("settle carries cost/model/numTurns for telemetry (§4)", () => {
    const run = runReducer("simple-turn");
    expect(run.settle?.costUsd).toBe(0.021598);
    expect(run.settle?.model).toBe("claude-opus-4-8"); // NB: the last TOP-LEVEL assistant model, NOT "[1m]" — verified from the fixture
    expect(run.settle?.numTurns).toBe(1);
  });
```

> **⚠️ LOW-1 (model pin):** the settle `model` is `state.lastAssistantModel` = the LAST TOP-LEVEL assistant message's `message.model`. Verified across all five fixtures it is **`claude-opus-4-8`** (NOT `claude-opus-4-8[1m]` — that string appears only on `message_start`/`modelUsage`, not the consolidated assistant message). Confirm per fixture in the red step: `grep '"type":"assistant"' test/fixtures/<name>.sdk.jsonl | grep -v '"parent_tool_use_id":"' | grep -o '"model":"[^"]*"' | tail -1`.

- [ ] **Step 2: Run it to verify it fails** — Run: `bun test test/reducer.test.ts -t "carries cost"`
  Expected: FAIL (`costUsd` is `undefined`).

- [ ] **Step 3: Implement** — in `src/reducer/reduce.ts`, in `handleResult`, change the returned object (frames line UNCHANGED):

```ts
  return {
    frames,
    settle: {
      stopReason: state.stopReason,
      usage: toResponseUsage(state.accumulated),
      costUsd: msg.total_cost_usd,
      model: state.lastAssistantModel,
      numTurns: msg.num_turns,
    },
  };
```

- [ ] **Step 4: Run the new test** — Run: `bun test test/reducer.test.ts -t "carries cost"`
  Expected: PASS.

- [ ] **Step 5: Update the 5 strict settle `toEqual` in reducer.test.ts** — the existing 5 assertions (`simple-turn` ~29, `tool-turn` ~46, `fetch-turn` ~96, `read-image` ~186, `subagent-turn` ~290) now fail because `toEqual` is exact and the settle grew 3 fields. For EACH, extend the expected object to include the real fixture values. Example for `simple-turn` (~line 29):

```ts
    expect(run.settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: stock.response.usage as never,
      costUsd: 0.021598,
      model: "claude-opus-4-8",
      numTurns: 1,
    });
```
Values per fixture — tool-turn: cost `0.047446`, numTurns `2`; fetch-turn: cost `0.069327`, numTurns `2`; read-image: cost `0.22156449999999994`, numTurns `3`; subagent-turn: cost `0.09722`, numTurns `2`; **model is `claude-opus-4-8` (NOT `[1m]`) for all five — verified**. (Re-confirm each with the greps above before pinning.)

- [ ] **Step 6: Update the 6th strict settle `toEqual` in turn.test.ts** — `test/turn.test.ts:68` (the `driveTurn` on `simple-turn`) is ALSO exact and must grow the same three fields:

```ts
    expect(settle).toEqual({
      stopReason: stock.response.stopReason,
      usage: /* existing */,
      costUsd: 0.021598,
      model: "claude-opus-4-8",
      numTurns: 1,
    });
```
(Read `test/turn.test.ts` lines 60-90 first to match the exact existing shape.)

- [ ] **Step 7: Run the full frame-golden + settle suites** — Run: `bun test test/reducer.test.ts test/turn.test.ts test/neutral-compat.test.ts`
  Expected: PASS. **The frame-golden assertions (`.map(project)` / `expectedFrames`) MUST be untouched and green** — if any frame assertion changed, you altered frame output; revert and only touch settle.

- [ ] **Step 8: Commit**

```bash
git add -- src/reducer/reduce.ts test/reducer.test.ts test/turn.test.ts
git commit -F .git-commit-msg-p1t2
```
(`feat(acp-adapter): P1.2 — handleResult bundles cost/model/numTurns into settle (frames verbatim)`)

### Task 1.3: Widen `SessionRuntime.submit` → `TurnOutcome`; thread every settle site

**Files:**
- Modify: `src/consumer.ts` (`SessionRuntime.submit` signature; `settleActive`, `boundarySettle`, and the 4 settle call-sites)
- Test: `test/consumer.test.ts`

**Interfaces:**
- Consumes: `TurnOutcome` (Task 1.1), reducer `settle` (Task 1.2).
- Produces: `SessionRuntime.submit(...): Promise<TurnOutcome>` — the long-lived path delivers cost/model/numTurns; cancelled/husk turns deliver `{stopReason, ...}` with `usage` absent.

> **Coordination:** `consumer.ts` is dirty (peer's Phase E). Coordinate / filtered-patch before editing (see pre-flight).

- [ ] **Step 1: Write the failing test** — in `test/consumer.test.ts`, add (mirror the existing `settles a turn end_turn` test ~line 210, which already reads `settle.usage?.totalTokens`):

```ts
  it("submit outcome carries cost/model/numTurns on the long-lived path (§4)", async () => {
    // fake query yields: system:init, assistant(text), result(usage, cost, model, num_turns)
    const p = runtime.submit("hi");
    // ...drive the fake query to a result with total_cost_usd + num_turns + model...
    const outcome = await p;
    expect(outcome.costUsd).toBe(/* the fake result's total_cost_usd */);
    expect(outcome.model).toBe(/* the fake assistant message's model — consumer.test's
      existing helper sets "claude-opus-4-8[1m]" at ~line 143; use THAT exact value,
      not a literal copy. NB: this is a FAKE-message pin, distinct from the real-fixture
      reducer tests which pin "claude-opus-4-8" (LOW-1) — both are correct for their
      own message source. */);
    expect(outcome.numTurns).toBe(/* the fake result's num_turns */);
  });
```
(Read `test/consumer.test.ts` lines 140-260 first: the `result(usage, stop)` helper builds the fake result message — extend it to accept `{ cost, numTurns, model }` or add a variant, and ensure the fake assistant message sets `model`.)

- [ ] **Step 2: Run it to verify it fails** — Run: `bun test test/consumer.test.ts -t "carries cost/model/numTurns"`
  Expected: FAIL (`outcome.costUsd` undefined — the current settle site drops it).

- [ ] **Step 3: Change the `SessionRuntime.submit` type** — in `src/consumer.ts`:
  - Import `TurnOutcome` from `./reducer/types.ts`.
  - `SessionRuntime.submit(...)` return type: `Promise<TurnOutcome>` (was `Promise<PromptResponse>`).
  - The internal `Turn.resolve`: `(r: TurnOutcome) => void`; `response = new Promise<TurnOutcome>(...)`.

- [ ] **Step 4: Thread the settle sites** — the reducer's `result.settle` (now widened) is the source. Change the sites (RE-LOCATE each by reading the current dirty tree — a peer's Phase E shifted line numbers ~5-8 down; the `~NNN` anchors are approximate):
  1. `settleActive` param type → `TurnOutcome`.
  2. `boundarySettle()` (the stream-`done` boundary, ~273) — **⚠️ CRITICAL correction (review CRITICAL-1): do NOT invent cross-turn cost/numTurns.** `boundarySettle` is reached ONLY when the stream died mid-turn (the live-turn terminal path settles-and-removes the turn the instant its own `result` arrives at ~439/256), so a turn reaching `boundarySettle` **by construction never saw its own `result`** → its `costUsd`/`numTurns` are legitimately ABSENT (leave `undefined`; NOT borrowed from a prior turn — that would misattribute turn N-1's dollar cost to turn N, re-committing the exact §11/R2 trap). `model` IS valid + current-turn-specific from `state.lastAssistantModel` (reset per turn at `state.ts:96`). So:
     ```ts
     function boundarySettle(): TurnOutcome {
       return cancelled
         ? { stopReason: "cancelled" }  // usage/cost/numTurns absent (R2-2)
         : {
             stopReason: state.stopReason,
             usage: toResponseUsage(state.accumulated),
             model: state.lastAssistantModel,  // valid: per-turn state; NOT lastSettle
             // costUsd + numTurns intentionally absent — no result reached this path
           };
     }
     ```
     **Do NOT add a module-scoped `lastSettle`** — it is both unnecessary (model is in `state`) and wrong (cost/numTurns must be absent, not borrowed from a scrubbed/prior turn).
  3. The live-turn settle (~439) — this IS the result-driven path, so pass the full `result.settle` fields:
     ```ts
     settleActive({
       stopReason: result.settle.stopReason,
       usage: result.settle.usage,
       costUsd: result.settle.costUsd,
       model: result.settle.model,
       numTurns: result.settle.numTurns,
     });
     ```
  4. The cancelled settles (`{ stopReason: "cancelled" }` at ~325,406, and in `cancel()` ~630) — keep as-is (usage/cost/numTurns absent is correct; already `TurnOutcome`-compatible).

- [ ] **Step 4b: Add the CRITICAL-1 regression test** — in `test/consumer.test.ts`, a test proving a stream-death boundary settle does NOT carry a prior turn's cost: turn 1 completes (result with cost `C1`), turn 2's stream dies at the boundary → turn 2's outcome has `costUsd === undefined` and `numTurns === undefined` (NOT `C1`). This is the mutation guard against the round-2 trap.

- [ ] **Step 5: Fix the session.ts consumer of `submit`** — `session.ts` `prompt` (line ~486) does `const settle = await runtime.submit(...)` then returns `{ stopReason, usage }`. That still compiles (it reads a subset). Leave the P1 return-to-ACP as the `{stopReason, usage}` subset; P2 adds the Seam-B emit. (Note in the code comment that the full `TurnOutcome` is now available here for P2.)

- [ ] **Step 6: Run the consumer + session suites** — Run: `bun test test/consumer.test.ts test/session.test.ts`
  Expected: PASS (new outcome test + all existing behaviour preserved — the existing tests read `.stopReason`/`.usage?` which still hold).

- [ ] **Step 7: typecheck + lint** — Run: `bun run typecheck && bun run lint`
  Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git diff --cached --name-status   # verify: only src/consumer.ts + test/consumer.test.ts
git add -- src/consumer.ts test/consumer.test.ts
git commit -F .git-commit-msg-p1t3
```
(`feat(acp-adapter): P1.3 — widen SessionRuntime.submit to deliver TurnOutcome (thread every settle site)`)

### P1 gate

- [ ] Full suite: `bun test && bun run typecheck && bun run lint` — all green.
- [ ] Frame goldens / neutral-compat / gap-8 verbatim (no frame assertion changed).
- [ ] **Independent adversarial subagent review** (see "Per-phase review" below) to consensus BEFORE the phase is considered done. Focus: did any frame output change? Is the settle threaded on the LONG-LIVED path (not just driveTurn)? Are cancelled/error outcomes `usage`-absent? Non-vacuous tests (mutation probe: revert the `costUsd:` line → does a test fail?).

---

## Phase P2 — Pipeline interface + Seam A/B wiring + zero-cost-when-absent

**Goal:** The general async capability-tiered pipeline (§3) + both seams wired into the session-manager and the connection, with a proven zero-cost/zero-behaviour-change path when no stages are configured. NO telemetry stage yet — tested with fake stages.

### Task 2.1: Pipeline types

**Files:**
- Create: `src/pipeline/types.ts`

**Interfaces:**
- Produces: `Capability`, `MiddlewareStage`, `TurnContext`, `Pipeline`. (`TurnOutcome` is imported from `../reducer/types.ts` — single definition, no duplication.)

- [ ] **Step 1: Write the types** (verbatim from design §3, `TurnOutcome` re-exported from reducer):

```ts
import type { RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import type { TurnOutcome } from "../reducer/types.ts";

export type { TurnOutcome };

export type Capability = "observe" | "transform" | "decide";

export interface TurnContext {
  readonly sessionId: string;
  readonly transport: "stdio" | "ws" | "http";
  readonly startedAt: number;
  firstChunkAt?: number;
  toolCalls: Map<string, number>;
  readonly scratch: Map<string, unknown>;
}

export interface MiddlewareStage {
  readonly name: string;
  readonly capability: Capability;
  onTurnStart?(ctx: TurnContext): Promise<void>;
  onTurnSettle?(ctx: TurnContext, outcome: TurnOutcome): Promise<void>;
  onFrame?(ctx: TurnContext, frame: SessionUpdate): Promise<void | SessionUpdate>;
  onPermissionRequest?(
    ctx: TurnContext,
    req: RequestPermissionRequest,
  ): Promise<void | { shortCircuit: RequestPermissionResponse } | { rewrite: RequestPermissionRequest }>;
}

/** The assembled pipeline the session-manager + connection decorator call. A
 *  default-absent pipeline is represented by `undefined` at the injection point, so
 *  the manager makes NO calls (zero cost); an explicitly-empty pipeline (no stages)
 *  is also a no-op but exists for the "configured but off" path. */
export interface Pipeline {
  readonly hasStages: boolean;
  makeContext(input: { sessionId: string; transport: TurnContext["transport"] }): TurnContext;
  onTurnStart(ctx: TurnContext): Promise<void>;
  onTurnSettle(ctx: TurnContext, outcome: TurnOutcome): Promise<void>;
  onFrame(ctx: TurnContext, frame: SessionUpdate): Promise<SessionUpdate>;
  onPermissionRequest(
    ctx: TurnContext,
    req: RequestPermissionRequest,
  ): Promise<{ shortCircuit: RequestPermissionResponse } | { rewrite: RequestPermissionRequest } | undefined>;
}
```

- [ ] **Step 2: typecheck** — Run: `bun run typecheck` — Expected: PASS.
- [ ] **Step 3: Commit** — `git add -- src/pipeline/types.ts` → `feat(acp-adapter): P2.1 — pipeline types (async capability-tiered, §3)`

### Task 2.2: `createPipeline` runner — ordering, fail-policy, timeout

**Files:**
- Create: `src/pipeline/pipeline.ts`
- Test: `test/pipeline.test.ts`

**Interfaces:**
- Consumes: `MiddlewareStage`, `TurnContext`, `Pipeline` (2.1).
- Produces: `createPipeline(stages: MiddlewareStage[], opts?: { stageTimeoutMs?: number }): Pipeline`; `emptyPipeline: Pipeline` (hasStages=false, all no-ops).

- [ ] **Step 1: Write the failing tests** — `test/pipeline.test.ts`:
  - ordering: two `observe` stages fire in registration order at `onTurnSettle`; a `transform` `onFrame` runs before an `observe` sees the frame.
  - fail-policy: an `observe` stage that THROWS in `onFrame` → the frame still passes through unchanged (fail-open, error swallowed to stderr); a `transform` stage that throws in `onFrame` → the frame is DROPPED (fail-closed, returns a sentinel the connection treats as "don't send"). *(Represent a dropped frame as `onFrame` returning a special `DROP` symbol OR the Pipeline contract returning `SessionUpdate | null`; pick one and pin it — recommend `null` = drop, and the connection decorator skips sending on `null`.)*
  - timeout: a stage whose `onTurnSettle` never resolves is bounded by `stageTimeoutMs` (observe → swallowed, turn proceeds).
  - scratch isolation: stage A writing `ctx.scratch` doesn't leak into stage B's view except via the shared map (documented coupling boundary).
  - zero-cost: `emptyPipeline.hasStages === false`; `onFrame` returns the same frame reference.

- [ ] **Step 2: Run to verify fail** — Run: `bun test test/pipeline.test.ts` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement `createPipeline`** — the runner:
  - `makeContext` → `{ sessionId, transport, startedAt: Date.now(), toolCalls: new Map(), scratch: new Map() }`.
  - Sort stages by capability tier (`transform` < `decide` < `observe` for the persist/egress ordering per §3 — pin: transform first so redaction precedes observe) then registration order. Cache the sorted lists per hook.
  - `onFrame`: fold the frame through each `transform` stage (`await stage.onFrame`); if a transform throws/times out → return `null` (fail-closed drop); then hand the (possibly rewritten) frame to each `observe` stage (fire-and-forget-ish but awaited; throw → swallow to stderr, continue). Return the final frame (or `null`).
  - `onTurnSettle` / `onTurnStart`: await each stage's hook; `observe` throw/timeout → swallow to stderr.
  - `onPermissionRequest`: `decide` stages first; the first returning `shortCircuit` wins; else the first `rewrite`; else `undefined`.
  - Per-stage timeout: wrap each hook call in `Promise.race([hook, timeout(stageTimeoutMs)])`; on timeout, apply the capability's fail-policy.
  - `emptyPipeline`: `{ hasStages: false, makeContext, onTurnStart: async()=>{}, onTurnSettle: async()=>{}, onFrame: async (_c,f)=>f, onPermissionRequest: async()=>undefined }`.

- [ ] **Step 4: Run** — Run: `bun test test/pipeline.test.ts` — Expected: PASS.
- [ ] **Step 5: typecheck + lint** — Expected: PASS.
- [ ] **Step 6: Commit** — `git add -- src/pipeline/pipeline.ts test/pipeline.test.ts` → `feat(acp-adapter): P2.2 — async pipeline runner (tiered ordering, fail-policy, timeout)`

### Task 2.3: Seam-A connection decorator

**Files:**
- Create: `src/pipeline/connection.ts`
- Test: `test/pipeline-connection.test.ts`

**Interfaces:**
- Consumes: `TurnConnection` (turn.ts), `Pipeline`, `TurnContext` (2.1/2.2).
- Produces: `wrapConnection(conn: TurnConnection, pipeline: Pipeline, ctxFor: (sessionId: string) => TurnContext | undefined): TurnConnection` — decorates `sessionUpdate` (looks up the active `TurnContext` by the frame's `params.sessionId`; **no-op tally/transform when none is active** — out-of-turn egress like `replaySessionHistory`'s `userMessageChunk` has no ctx, §HIGH-1); runs `onFrame` transform; tallies `ctx.toolCalls` from `tool_call` frames; sets `ctx.firstChunkAt` on the first real assistant TEXT `agent_message_chunk` — NOT thought, NOT eventChunk, §4 LOW-2) and `requestPermission` (runs `onPermissionRequest` decide/short-circuit/rewrite). `notify` passes through.

> **⚠️ HIGH-1 (context lifetime):** ONE `TurnConnection` serves MANY sessions in a manager (`createAgent` builds one manager per ACP connection; frames are multiplexed by `sessionId`). A single manager-scoped `currentCtx` would misattribute session A's frames to session B when prompts overlap. So `wrapConnection` MUST select the ctx by the frame's `params.sessionId` via the `ctxFor` accessor, and no-op when it returns `undefined` (out-of-turn egress). The accessor reads a `Map<sessionId, TurnContext>` owned by the manager (§P2.4).
>
> **⚠️ MEDIUM-2 (tally source):** the tool NAME is under `_meta.claudeCode.toolName`, NOT a top-level `frame.name` (see `src/reducer/frames.ts:86-104` `toolMeta`; tests read `f._meta?.claudeCode?.toolName`). Tally reads `frame._meta?.claudeCode?.toolName`, keyed by unique `toolCallId` (a `tool_call_update` for a seen id does NOT re-count).

- [ ] **Step 1: Write the failing tests** — `test/pipeline-connection.test.ts`:
  - a `transform` stage rewriting a frame → the wrapped `sessionUpdate` sends the rewritten frame; a `null` (drop) → `sessionUpdate` is NOT called on the underlying conn.
  - tool tally: sending two `tool_call` frames (built by the REAL reducer, names "Read","Bash" under `_meta.claudeCode.toolName` — independent oracle, NOT a hand-built `{name}` shape) → `ctx.toolCalls` = `{Read:1, Bash:1}`; a repeat `tool_call_update` for the same `toolCallId` does NOT double-count.
  - ttft: the first `agent_message_chunk` with `content.type==="text"` sets `ctx.firstChunkAt`; an `agent_thought_chunk` before it does NOT; an `eventChunk` (agent_message_chunk carrying `_meta.claudeCode.event`) does NOT.
  - **sessionId routing (HIGH-1):** frames for session A tally into A's ctx; a frame for session B (with a distinct active ctx) tallies into B's, NOT A's; a frame whose `sessionId` has NO active ctx (`ctxFor` returns undefined) is forwarded unchanged and tallies nothing (no crash).
  - permission short-circuit: a `decide` stage returning `{shortCircuit}` → `requestPermission` returns it WITHOUT calling the underlying conn.
  - observe-only pass-through: with `emptyPipeline`, `wrapConnection` returns a decorator that forwards every call unchanged (or skip wrapping entirely — see 2.4).

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement `wrapConnection`.** In `sessionUpdate({ sessionId, update })`, look up `const ctx = ctxFor(sessionId)`; if `ctx === undefined`, run the frame through `pipeline.onFrame(?)` only if a manager-wide transform is desired — **simplest correct behaviour: skip tally + skip transform when no ctx, forward the raw frame** (out-of-turn egress must not be dropped/transformed by a turn-scoped pipeline). When `ctx` present: tally + ttft, then `const out = await pipeline.onFrame(ctx, update)`; forward only if `out !== null`. Distinguish a real text chunk from an event chunk: `update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && !(update._meta?.claudeCode?.event)`. Tally: `if (update.sessionUpdate === "tool_call") { const name = update._meta?.claudeCode?.toolName; const id = update.toolCallId; if (name && id && !seen.has(id)) { seen.add(id); ctx.toolCalls.set(name, (ctx.toolCalls.get(name) ?? 0) + 1); } }` (track `seen` toolCallIds in `ctx.scratch`).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: typecheck + lint + commit** — `feat(acp-adapter): P2.3 — Seam-A egress/control decorator (frame transform, tool/ttft tally, permission decide)`

### Task 2.4: Seam-B wiring in the session-manager + optional injection

**Files:**
- Modify: `src/session.ts` (`ServerHooks` gains `pipeline?`; `prompt` = Seam B for BOTH backends), `src/agent.ts` (thread `pipeline`)
- Test: `test/session.test.ts`

**Interfaces:**
- Consumes: `Pipeline`, `wrapConnection` (2.3), `TurnOutcome` (P1).
- Produces: `ServerHooks.pipeline?: Pipeline`; `prompt` fires `onTurnStart`→(submit/driveTurn)→`onTurnSettle` (finally, synthesized error outcome on throw); connection wrapped with Seam A when `pipeline?.hasStages`.

> **Coordination:** `session.ts` is dirty (peer's Phase E, +100 lines incl. a `prompt` hunk at ~542). Coordinate / filtered-patch before editing.

- [ ] **Step 1: Write the failing tests** — `test/session.test.ts` (use a fake `Pipeline` recording calls):
  - a normal `prompt` fires `onTurnStart` once then `onTurnSettle(outcome)` once, outcome carrying cost/model (long-lived path).
  - a cancelled turn fires `onTurnSettle` with `usage` absent.
  - a THROWN turn (make the fake runtime.submit reject, e.g. husk) STILL fires `onTurnSettle` (from the finally) with a synthesized `{ stopReason: "error", errorKind }` outcome, and the original error still propagates to the caller.
  - **MEDIUM-1: a rejecting `onTurnSettle` must NOT mask the turn error NOR wedge the session** — with a fake pipeline whose `onTurnSettle` rejects, a normal turn still returns its outcome, a thrown turn still surfaces the ORIGINAL error (not the emit's), and `session.busy` is `false` afterward (a follow-up prompt is accepted, not rejected "session busy").
  - **HIGH-1: two concurrent sessions** (long-lived, both admitted) each get their OWN `TurnContext` at `onTurnSettle` (distinct sessionIds; no cross-attribution).
  - NO pipeline (undefined) → the fake is never constructed; existing session tests unchanged (zero behaviour change).

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement Seam B** — in `session.ts`:
  - `ServerHooks.pipeline?: Pipeline` and `ServerHooks.transport?: "stdio" | "ws" | "http"` (default `"stdio"`).
  - In `createSessionManagerFor`: `const pipeline = hooks?.pipeline; const transport = hooks?.transport ?? "stdio";`.
  - **Context ownership (HIGH-1): a manager-scoped `const activeCtx = new Map<string, TurnContext>()`** keyed by sessionId. Build the Seam-A wrapped connection ONCE at manager construction (so the runtime/driver hold it): `const conn = pipeline?.hasStages ? wrapConnection(connection, pipeline, (sid) => activeCtx.get(sid)) : connection;` — use `conn` everywhere the manager currently passes `connection` into `createSessionRuntime`/`createCanUseTool`/`driveTurn`/`replaySessionHistory`. Out-of-turn egress (replay) selects no ctx → forwarded raw (correct).
  - `prompt` body (both backends) — wrap the EXISTING logic; **cleanup runs unconditionally FIRST in the finally, then a GUARDED emit that can never mask the error or block cleanup (MEDIUM-1); preserve the long-lived inner husk-reclaim try/catch (LOW-2)**:
    ```ts
    const ctx = pipeline?.hasStages ? pipeline.makeContext({ sessionId: params.sessionId, transport }) : undefined;
    if (ctx) { activeCtx.set(params.sessionId, ctx); await pipeline!.onTurnStart(ctx); }
    let outcome: TurnOutcome | undefined;
    try {
      // ...existing long-lived branch (KEEP its inner try/catch husk-reclaim + rethrow, LOW-2)
      //    OR per-turn branch... capture the FULL TurnOutcome:
      outcome = /* runtime.submit(...) result, or driveTurn(...) settle */;
      return { stopReason: outcome.stopReason as PromptResponse["stopReason"], usage: outcome.usage as PromptResponse["usage"] };
    } catch (err) {
      if (ctx) { outcome = { stopReason: "error", errorKind: err instanceof Error ? err.name : "unknown" }; }
      throw err;
    } finally {
      // Unconditional cleanup FIRST — must run even if the emit throws (MEDIUM-1).
      // ⚠️ These two lines are a SKETCH: match the CURRENT session.ts cleanup exactly
      // (the real code uses enter()/release() + a span-scoped markActive guard like
      // `if (!(session.runtime?.isBusy() ?? false)) registry?.markActive(id, false)`,
      // NOT a bare `session.busy` field — re-read the dirty tree before writing).
      session.busy = false;
      registry?.markActive(params.sessionId, false);
      // Guarded emit — fail-open, never masks the turn error, never wedges the session.
      if (ctx) {
        try { await pipeline!.onTurnSettle(ctx, outcome ?? { stopReason: "error", errorKind: "unknown" }); }
        catch (e) { console.error("[claude-acp] telemetry onTurnSettle failed:", e); }
        activeCtx.delete(params.sessionId);
      }
    }
    ```
    (Fold the EXISTING `finally { session.busy = false; registry?.markActive(...) }` into THIS finally — do not leave two.)
  - `driveTurn` already returns the widened `TurnSettle` (P1.2), `TurnOutcome`-compatible — use it directly for the per-turn path. The long-lived path's `runtime.submit` returns the full `TurnOutcome` (P1.3).
- [ ] **Step 4: Thread `pipeline` through `agent.ts`** — `createAgent(connection, sdk, hooks)` already passes `hooks` to `createSessionManager*`; since `pipeline` is a field of `ServerHooks`, no signature change needed — just ensure `ServerHooks` carries it. Confirm `createAgent` forwards `hooks` unchanged (it does).
- [ ] **Step 5: Run** — Run: `bun test test/session.test.ts` — Expected: PASS (new Seam-B tests + all existing).
- [ ] **Step 6: Zero-behaviour-change proof** — Run the FULL suite `bun test`. Expected: every pre-existing test green with no pipeline configured.
- [ ] **Step 7: typecheck + lint + commit** — verify pathspec `src/session.ts src/agent.ts test/session.test.ts` → `feat(acp-adapter): P2.4 — Seam-B lifecycle-emit (try/finally, synthesized error outcome) + optional pipeline injection`

### P2 gate

- [ ] `bun test && bun run typecheck && bun run lint` green; ≥80% per-file on `src/pipeline/*`.
- [ ] Zero-cost proven: a micro-assertion that `emptyPipeline.onFrame` returns the same reference + existing suites unchanged.
- [ ] **Adversarial subagent review** to consensus: is the error-turn emit really in the `finally` (throw a turn in a test, assert emit fired)? Is ttft pinned to real text (mutation probe: point it at thought chunks → test fails)? Is the decorator per-context correct across turns? Fail-policy: transform-throw drops, observe-throw passes.

---

## Phase P3 — Telemetry stage + TurnRecord + content-free serializer

**Goal:** The telemetry `observe` stage that builds a content-free `TurnRecord` at `onTurnSettle` and hands it to a (fake, in P3) sink; the structural content-free guarantee (closed type + negative test + whitelist serializer).

### Task 3.1: `TurnRecord` + whitelist serializer

**Files:**
- Create: `src/pipeline/record.ts`
- Test: `test/telemetry-record.test.ts`

**Interfaces:**
- Produces: `TurnRecord` (closed, §4); `serializeTurnRecord(rec: TurnRecord): Record<string, unknown>` — emits ONLY the known keys.

- [ ] **Step 1: Write the failing tests** — `test/telemetry-record.test.ts`:
  - `serializeTurnRecord` on a full record → object with exactly the known keys.
  - an object with an EXTRA `promptText` key cast in → serializer output does NOT contain `promptText` (whitelist drops it). This is the runtime half of content-free (§9).
  - usage-absent record (cancelled) → `usage` key omitted (not `undefined`).

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement** — `TurnRecord` exactly per §4 (schemaVersion, ts, sessionId, transport, model?, stopReason, usage?{...}, timing{ttftMs?,durationMs}, tools, numTurns?, retries?). `serializeTurnRecord` builds a fresh object copying only those keys (nested `usage`/`timing` also key-whitelisted); omit optional keys when undefined.
- [ ] **Step 4: Add the compile-time NEGATIVE guard** — a type-level test: `const _contentFree: HasNoContentFields<TurnRecord> = true;` where `HasNoContentFields` is a conditional type that resolves to `never` if a `content`/`text`/`prompt`-ish field appears. (Or simpler: a `// @ts-expect-error` test that adding `text: string` to a `TurnRecord` literal fails.) Pin one; recommend the `@ts-expect-error` literal test in the test file for clarity.
- [ ] **Step 5: Run + typecheck + commit** — `feat(acp-adapter): P3.1 — content-free TurnRecord + key-whitelist serializer (§9)`

### Task 3.2: Telemetry stage

**Files:**
- Create: `src/pipeline/telemetry.ts`
- Test: `test/telemetry-stage.test.ts`

**Interfaces:**
- Consumes: `MiddlewareStage`, `TurnContext`, `TurnOutcome`, `TurnRecord`, `TelemetrySink` (3.3 — define the interface here or in sink.ts; put `TelemetrySink` in `sink.ts` and import).
- Produces: `createTelemetryStage(sink: TelemetrySink): MiddlewareStage` (capability `"observe"`).

- [ ] **Step 1: Write the failing tests** — `test/telemetry-stage.test.ts` (fake sink recording `emit`):
  - a settle with a full outcome + a ctx (startedAt, firstChunkAt, toolCalls{Read:1}) → `sink.emit` called with the exact `TurnRecord` (ttftMs = firstChunkAt-startedAt, durationMs = now-startedAt within tolerance, tools {Read:1}, usage present, numTurns).
  - a cancelled outcome (usage absent) → record with stopReason "cancelled", `usage` omitted, timing+tools present (no schema violation, R2-2).
  - an error outcome → stopReason "error", usage omitted.

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement** — `onTurnSettle(ctx, outcome)`: build the record (`ts: new Date().toISOString()`, `transport: ctx.transport`, `model: outcome.model`, `stopReason`, `usage: outcome.usage ? {...map...} : undefined`, `timing: { ttftMs: ctx.firstChunkAt ? ctx.firstChunkAt - ctx.startedAt : undefined, durationMs: Date.now() - ctx.startedAt }`, `tools: Object.fromEntries(ctx.toolCalls)`, `numTurns`, `retries`); `sink.emit(record)`. Never throw (observe fail-open is the pipeline's job, but keep the stage clean).
- [ ] **Step 4: Run + typecheck + lint + commit** — `feat(acp-adapter): P3.2 — telemetry observe stage (per-turn TurnRecord at settle)`

### P3 gate

- [ ] Suite green; ≥80% on record.ts/telemetry.ts.
- [ ] **Adversarial review:** is content-free enforced at BOTH levels (type + serializer)? Mutation probe: add a content field → does a test fail? Cancelled/error records schema-valid (usage absent)?

---

## Phase P4 — OTEL + HTTP sinks + config + validator + flush-on-shutdown + integration

**Goal:** The real sinks (OTEL exporter + HTTP/NDJSON), the buffered fail-open wrapper, the operator-locked config + fail-closed validator, flush wired into shutdown, and the fake-collector integration proof.

### Task 4.1: Install OTEL deps

**Files:** Modify: `package.json`

- [ ] **Step 1: Install (pinned latest stable)** —
```bash
bun add @opentelemetry/exporter-metrics-otlp-http@0.220.0 @opentelemetry/exporter-logs-otlp-http@0.220.0 @opentelemetry/sdk-metrics@2.9.0 @opentelemetry/sdk-logs@0.220.0 @opentelemetry/api@^1.9.0 @opentelemetry/api-logs@0.220.0
```
(If a newer stable exists at run time, use it — don't downgrade. Verify no peer-dep warnings.)
- [ ] **Step 2: typecheck** — Expected: PASS.
- [ ] **Step 3: Commit** — `git add -- package.json bun.lock` → `build(acp-adapter): pin OTEL OTLP/HTTP exporter deps for telemetry sink`

### Task 4.2: Buffered fail-open sink wrapper

**Files:**
- Create: `src/pipeline/sink.ts`
- Test: `test/telemetry-sink.test.ts`

**Interfaces:**
- Produces: `TelemetrySink { emit(record: TurnRecord): void; flush(): Promise<void> }`; `createBufferedSink(exporter: RecordExporter, opts: { bufferMax: number; batchIntervalMs?: number }): TelemetrySink` where `RecordExporter = { export(batch: TurnRecord[]): Promise<void> }` (the OTEL/HTTP sinks implement this).

- [ ] **Step 1: Write the failing tests** — `test/telemetry-sink.test.ts` (fake exporter):
  - `emit` never throws even if the exporter rejects (fail-open); the turn is not blocked (`emit` is sync + returns immediately).
  - bounded: `bufferMax=3`, emit 5 → buffer holds ≤3; the 2 oldest dropped; a `droppedCount` is tracked + surfaced (a getter or a periodic diagnostic).
  - `flush()` drains the buffer through `export` and resolves; after flush the buffer is empty.
  - backpressure: flood 1000 emits with a slow exporter → memory bounded to `bufferMax`.

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement** — a ring buffer (array + head index or shift with cap), a background flusher (`setInterval(batchIntervalMs)` — created lazily, `unref`'d so it never keeps the loop alive), drop-oldest-counted on overflow, `emit` pushes + returns, `flush` awaits an in-flight export then exports the remainder. `export` errors are swallowed to stderr (fail-open) + counted. Expose `droppedCount`.
- [ ] **Step 4: Run + typecheck + lint + commit** — `feat(acp-adapter): P4.2 — buffered fail-open sink (bounded ring, drop-oldest-counted, flush)`

### Task 4.3: Telemetry config + validator

**Files:**
- Create: `src/pipeline/config.ts`
- Test: `test/telemetry-config.test.ts`

**Interfaces:**
- Produces: `TelemetryConfig` (`mode: "off"|"server"|"all"`, `sink: "otlp"|"http"`, `otlpEndpoint?`, `httpEndpoint?`, `headers: Record<string,string>`, `allowInsecure: boolean`, `bufferMax: number`); `readTelemetryConfig(env): TelemetryConfig`; `telemetryConfigError(cfg): string | undefined`.

- [ ] **Step 1: Write the failing tests** — `test/telemetry-config.test.ts`:
  - defaults: unset → `mode:"server"` (§6 default), `bufferMax` sane default.
  - parse `CLAUDE_ACP_TELEMETRY=off|server|all`, `_SINK`, `_OTLP_ENDPOINT`, `_HTTP_ENDPOINT`, `_HEADERS` (`k=v,k=v`), `_ALLOW_INSECURE`, `_BUFFER_MAX`.
  - validator: enabled (`server`/`all`) with no endpoint for the chosen sink → error string (fail-closed).
  - HTTPS-required: an `http://` endpoint without `_ALLOW_INSECURE=1` → error; with `=1` → OK.
  - `off` → validator returns undefined regardless.

- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement** — mirror `src/config.ts`'s `readConfig`/`serverConfigError` style (pure, env-only). `telemetryConfigError` checks endpoint presence + scheme.
- [ ] **Step 4: Run + typecheck + lint + commit** — `feat(acp-adapter): P4.3 — operator-locked telemetry config + fail-closed validator (§6)`

### Task 4.4: OTEL + HTTP exporters + the assembly entry

**Files:**
- Create: `src/pipeline/otel-sink.ts`, `src/pipeline/http-sink.ts`, `src/pipeline/index.ts`
- Modify: `bunfig.toml` (coverage-exclude the two network sinks)

**Interfaces:**
- Produces: `createOtelExporter(cfg): RecordExporter` (metrics for counters `claude_code.token.usage`/`cost.usage`/`active_time` + an OTLP log for the per-turn event, §5); `createHttpExporter(cfg): RecordExporter` (batch-POST NDJSON, bearer/header, HTTPS-required); `buildTelemetryPipeline(cfg, transport): { pipeline: Pipeline; flush: () => Promise<void> } | undefined` — undefined when `mode==="off"` or (`mode==="server"` and transport is stdio).

- [ ] **Step 1: Write the failing test at the assembly seam** — in `test/telemetry-integration.test.ts` (this is the P4 integration test, expanded in 4.6), a first unit-ish assertion: `buildTelemetryPipeline({mode:"off",...})` → `undefined`; `buildTelemetryPipeline({mode:"all", sink:"http", httpEndpoint:"https://x"}, "stdio")` → a pipeline with `hasStages===true` + a `flush` fn.
- [ ] **Step 2: Run to verify fail** — Expected: FAIL.
- [ ] **Step 3: Implement `otel-sink.ts`** — use `MeterProvider` + `PeriodicExportingMetricReader` with `OTLPMetricExporter` for the three counters (attributes: model/transport/stopReason); use `LoggerProvider` + `BatchLogRecordProcessor` with `OTLPLogExporter` for the per-turn event log (body = `serializeTurnRecord(record)`; NEVER raw content). Wrap as a `RecordExporter` whose `export(batch)` records the metrics + emits the logs, and whose `flush()` calls the providers' `forceFlush`. **Do not hand-roll the wire.**
- [ ] **Step 4: Implement `http-sink.ts`** — `export(batch)` = POST `batch.map(r => JSON.stringify(serializeTurnRecord(r))).join("\n")` to `httpEndpoint` with the configured headers; refuse a non-HTTPS endpoint unless `allowInsecure`.
- [ ] **Step 5: Implement `index.ts` `buildTelemetryPipeline`** — read the config decision (off/server-vs-transport/all), pick the exporter by `cfg.sink`, wrap in `createBufferedSink`, build the telemetry stage, `createPipeline([stage])`, return `{ pipeline, flush: () => sink.flush() }`.
- [ ] **Step 6: Coverage-exclude the network sinks** — add to `bunfig.toml` `coveragePathIgnorePatterns`: `"src/pipeline/otel-sink.ts"`, `"src/pipeline/http-sink.ts"` with a comment (they are network I/O shells, validated by the integration test through a real fake collector — same rationale as `server/listen.ts`).
- [ ] **Step 7: Run + typecheck + lint + commit** — `feat(acp-adapter): P4.4 — OTEL + HTTP exporters + telemetry pipeline assembly`

### Task 4.5: Wire the flush handle into the front-ends' shutdown

**Files:**
- Modify: `src/frontend/server.ts`, `src/frontend/stdio.ts`, `src/agent.ts` (thread transport + pipeline), `src/serve.ts` (if the flush handle rides through)
- Test: covered by 4.6 integration (flush-on-shutdown)

**Interfaces:**
- Consumes: `buildTelemetryPipeline` (4.4).
- Produces: `createAcpServer`/`runServer` expose a flush handle (§5 R2-5); `runStdio` flushes on exit.

- [ ] **Step 0: Fail-closed enforcement (HIGH-2, §6) — NOT optional.** Before building any pipeline, the front-end validates: `const tcfg = readTelemetryConfig(process.env); const terr = telemetryConfigError(tcfg); if (terr) { console.error("[claude-acp] refusing to start: telemetry misconfigured:", terr); process.exit(2); }` — mirroring `serverConfigError` enforcement (`config.ts`/`server.ts:67-71`). In stdio, the equivalent guard runs in `runStdio` before wiring. A misconfigured operator (enabled + no/invalid endpoint, or `http://` without `_ALLOW_INSECURE`) learns immediately. Add a unit/integration assertion that an enabled-but-endpointless config aborts (exit code 2 / thrown).
- [ ] **Step 1: server.ts** — in `createAcpServer`, call `buildTelemetryPipeline(tcfg, "ws")`; if present, pass `pipeline` + `transport:"ws"` into `hooks` for `createAgent` and RETURN the `flush` up (change `createAcpServer` to return `{ server, flush }` or attach flush to a returned handle). In `runServer`, capture the flush and call it inside `shutdown()` BEFORE `process.exit(0)`: `void handle.stop().finally(() => flush().finally(() => process.exit(0)))`.
- [ ] **Step 2: stdio.ts** — build `buildTelemetryPipeline(cfg, "stdio")` (opt-in: only when `mode==="all"` for stdio); thread the pipeline into `serve`→`createAgent` via a hooks path (stdio currently calls `serve(stream)` with the default `createAgent` — extend `serve` to accept an optional `hooks`/`makeAgent` that carries the pipeline, or pass a custom `makeAgent`). Wire `flush()` into `shutdown()` before `process.exit(0)`.
- [ ] **Step 3: agent.ts** — ensure `ServerHooks.pipeline` + `.transport` flow through `createAgent` → `createSessionManager*` (already forwards `hooks`).
- [ ] **Step 4: Run the existing front-end-adjacent tests** (`test/agent.test.ts`, `test/server-ws.test.ts`, `test/smoke.test.ts`) — Expected: PASS (zero change when telemetry off; the smoke test runs stdio with no telemetry env → unchanged).
- [ ] **Step 5: typecheck + lint + commit** — `feat(acp-adapter): P4.5 — thread telemetry pipeline + flush-on-shutdown into both front-ends`

### Task 4.6: Fake-collector integration test

**Files:**
- Create/expand: `test/telemetry-integration.test.ts`

- [ ] **Step 1: Write the tests** — a `Bun.serve` fake collector on `127.0.0.1:0`:
  - **HTTP sink, on:** run a prompt through `createAcpServer` (injected fake SDK, as `server-ws.test.ts` does) with `CLAUDE_ACP_TELEMETRY=all`, `_SINK=http`, `_HTTP_ENDPOINT=http://127.0.0.1:<port>`, `_ALLOW_INSECURE=1` → the collector receives ONE NDJSON `TurnRecord` line for the turn; assert its keys (content-free) + stopReason + tools; assert NO content-bearing key present.
  - **cancelled + error turns** each still produce a record (stopReason cancelled/error, usage absent).
  - **off → zero traffic:** telemetry off → the collector receives nothing; the turn still settles.
  - **dead collector → fail-open:** point the endpoint at a closed port → the prompt STILL settles (turn not blocked); the buffer drops + counts.
  - **flush-on-shutdown:** emit a record, call the exposed `flush()` → the collector receives the buffered record before the resolve.
- [ ] **Step 2: Run** — Run: `bun test test/telemetry-integration.test.ts` — Expected: PASS.
- [ ] **Step 3: typecheck + lint + commit** — `test(acp-adapter): P4.6 — fake-collector integration (record-per-turn, fail-open, flush-on-shutdown, off=silent)`

### P4 gate + EXIT CRITERIA

- [ ] `bun test && bun run typecheck && bun run lint && bun test --coverage` — all green; ≥80% per-file (network shells excluded with justification).
- [ ] Telemetry records reach the fake collector for every turn (normal/cancelled/error, no content ever).
- [ ] Fail-open (dead collector never blocks a turn); flush-on-shutdown; operator-locked + fail-closed config.
- [ ] The stdio agent + all existing suites unchanged when telemetry is off.
- [ ] **Final adversarial subagent review** to consensus.
- [ ] **Living docs updated at close** (per repo CLAUDE.md): this plan's File-by-file as-built section filled; README/spec status noting telemetry shipped; the design's §-as-built annotations; a memory pointer if there's cross-project recall value.

---

## Per-phase review protocol (subagent-review, adversarial)

After each phase is suite-green and BEFORE the pathspec commit(s) are considered final:
1. Dispatch an INDEPENDENT adversarial subagent (e.g. `ecc:typescript-reviewer` for code + a general adversarial reviewer for the round-2 subtleties). Explicitly instruct it with THIS project's judging axis (long-term-correctness over ROI; content-free structural; frames-verbatim; no swallowed errors) — do NOT let it default to YAGNI/ROI.
2. It checks: correctness, the round-2 subtleties (long-lived delivery, error-turn emit, numTurns sourcing, settle-test blast radius), and NON-VACUOUS tests via mutation probes (revert a key line → a test must fail).
3. Fold findings; re-review (re-wake the same agent) to consensus. Record any NOT-adopted suggestion + why (record-not-adopted).
4. If a review surfaces a DESIGN problem (not a bug), PAUSE → update the design-of-record → discuss with the user; don't push through.

## Self-Review (author checklist — done at plan-write)

- **Spec coverage:** §2 seams → P2; §3 interface/fail-policy/timeout → P2.1-2.2; §4 TurnOutcome/settle/numTurns/ttft/tools → P1 + P2.3 + P3.2; §5 sink (OTEL+HTTP, fail-open, buffer, flush) → P4.2/4.4/4.5; §6 config → P4.3; §7 testing → each phase's tests + the 6-assertion blast radius; §8 boundaries → interface accommodates (no code); §9 content-free → P3.1. All covered.
- **Corrections folded (record-not-adopted / design-undercounts):** (a) settle-test blast radius is **6** strict `toEqual`, not 5 — `test/turn.test.ts:68` added (design §7 omitted it). (b) OTEL versions pinned to verified latest stable (`0.220.0`/`2.9.0`). (c) drop-frame representation pinned to `null` (design left it open). (d) Seam-A wrapping pinned to a **sessionId-keyed context map** (not a single accessor). These are plan-level decisions consistent with the design; none change the design's intent → no design-doc edit needed, but flagged here for the reviewer.
- **Adversarial-review findings folded (round 1, to consensus):**
  - **CRITICAL-1** — the original P1.3 `boundarySettle` `lastSettle` mechanism fabricated cross-turn cost/model/numTurns (re-committing the §11/R2 trap one layer down). FIXED: `boundarySettle` leaves cost/numTurns ABSENT (no result reached that path) and takes `model` from the per-turn `state.lastAssistantModel`; the `lastSettle` mechanism is deleted; a regression test (P1.3 Step 4b) guards it.
  - **HIGH-1** — a single manager-scoped `currentCtx` misattributes frames across the MANY sessions one connection serves. FIXED: `wrapConnection` takes a `ctxFor(sessionId)` accessor over a manager-owned `Map<sessionId, TurnContext>`; out-of-turn egress (replay) with no active ctx is forwarded raw; tests cover two concurrent sessions + null-ctx.
  - **HIGH-2** — fail-closed telemetry validation was defined+tested but left "(Optional)" and never wired. FIXED: P4.5 Step 0 enforces `telemetryConfigError` at startup (exit 2), mirroring `serverConfigError`; assertion added.
  - **MEDIUM-1** — a rejecting `onTurnSettle` in the `finally` could mask the turn error + skip `busy=false` cleanup (wedging the session). FIXED: cleanup runs unconditionally FIRST, the emit is guarded (try/catch → stderr, never masks); test added.
  - **MEDIUM-2** — tool-name tally source is `_meta.claudeCode.toolName`, not `frame.name`. FIXED: pinned in P2.3 + an independent-oracle tally test (real reducer frames).
  - **LOW-1** — model pin was wrong (`claude-opus-4-8[1m]` → actually `claude-opus-4-8`). FIXED: corrected all pins + a verify-grep.
  - **LOW-2** — preserve the long-lived inner husk-reclaim try/catch inside the new try/finally. FIXED: called out in P2.4 Step 3.
  - **LOW-3** — sink-level HTTPS refusal (in coverage-excluded `http-sink.ts`) isn't exercised by the integration test (which uses `http://`+`_ALLOW_INSECURE=1`). ACCEPTED as-is: the TESTED guard is the config validator (P4.3); the sink-level check is defense-in-depth in a shell. Noted, not changed.
  - **Reviewer PASSED (verified sound):** blast-radius=6 exact; frames verbatim; numTurns via settle channel; ttft discriminator; content-free at both sinks; coverage feasibility. No action needed.
- **Type consistency:** `TurnOutcome` defined once (reducer/types.ts), re-exported by pipeline/types.ts. `TurnSettle` (reducer) vs `TurnOutcome` (manager) distinction held throughout. `RecordExporter` vs `TelemetrySink` boundary consistent (sink wraps exporter).
- **Placeholder scan:** the few "read the exact shape first" notes (consumer.test result helper, turn.test settle line) are deliberate — those files are dirty/peer-owned and the exact surrounding lines must be confirmed at edit time, not guessed. Every code block that CAN be pinned is pinned.
