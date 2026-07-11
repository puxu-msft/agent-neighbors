# codex_spawn Async Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn `codex_delegate` (blocking one-shot) into `codex_spawn` (pure async spawn) + add `codex_await` (bounded-block collect), give handles a distill accumulator, replace gate auto-decline with gate-yield, make push the normal delivery, and add graceful reclaim — delivering full Claude Agent + SendMessage + TaskOutput parity.

**Architecture:** Source of truth is `claude-remote-3rd/codex-broker/src/{codex,mcp}/*.mjs`; the plugin `plugins/codex-subagent` holds a **byte-exact drift-guarded vendored copy**. Every behavior change lands in `codex-broker/src`, then `bun plugins/codex-subagent/scripts/sync-core.mjs` re-vendors, and `bun plugins/codex-subagent/test-selfcheck.mjs`'s drift-guard asserts vendored ≡ source. Behavior tests are `$0` manager/handle-level contracts in `codex-broker/scenarios/` using `FakeCodexClient` + `delegatingConnector` (no real app-server).

**Tech Stack:** Node/Bun ESM (`.mjs`, no TypeScript, no build), zero third-party in core (sdk/zod-free), `node:test`-compatible scenario runners driven by `codex-broker/test-selfcheck.mjs` tiers.

**Spec (source of truth for requirements):** [`../spec/2026-07-11-codex-delegate-async-parity.md`](../spec/2026-07-11-codex-delegate-async-parity.md) — v5. Every AC (AC1–AC17) below is copied from spec §5. Read spec §2 (mechanisms) + §4 (decomposition) before starting.

## Global Constraints

- **Vendored discipline:** edit ONLY `claude-remote-3rd/codex-broker/src/…`; NEVER hand-edit `plugins/codex-subagent/mcp|codex/…` (regenerated). After each source change run `bun plugins/codex-subagent/scripts/sync-core.mjs` then `bun plugins/codex-subagent/test-selfcheck.mjs` (drift-guard + tiers must pass). — spec §4.2
- **10 drift-guarded files:** `codex/{events,connection,transport,session,protocol}.mjs` + `mcp/{_build-server,manager,handle,tools,_exit-on-disconnect}.mjs`. `plugin.json` is plugin-native (NOT vendored). — spec §4.2
- **Tool-name-set assertion (recompute, not +1):** after rename+add, the sorted 10-tool string is EXACTLY `codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop` (verified `node .sort()`). Update all three sites: `plugins/codex-subagent/test-selfcheck.mjs:56,60-61`; `codex-broker/scenarios/mcp-tools-contract.mjs:414,420`; `_build-server.mjs` human "nine tools"→"ten tools" prose (both vendored copies). — spec §4.2
- **No plugin-layer gate auto-decline anywhere:** the codebase must contain NO automatic `rejectOpenGates()` call driven by a spawn/distill turn hitting a gate, and NO watchdog tier-1 gate-kill. Gates are pinned + surfaced. — spec §2.4, §2.6 inv4
- **Timers/timeouts:** tests use injectable clock / manual timer firing, never wall-clock `sleep`. — spec §5 preamble
- **`MAX_HANDLES` production source of truth is `plugin.json.default` (must be 1024), not just the code constant** (`.mcp.json` injects `${user_config.MAX_HANDLES}` which overrides the constant). — spec §4.1, §4.2
- **Git:** shared worktree — stage only your exact paths (`git add -- <paths>`), never `git add -A`; commit per green task. — repo CLAUDE.md

---

## File Structure

| File | Responsibility | Tasks |
|---|---|---|
| `codex-broker/src/mcp/handle.mjs` | handle-side distill accumulator (2 slots), `distillTurn` state, gate-yield (pin + surface, no decline), split exemptions (`distillTurn`∪gated-pinned for tier-2; `reapMode` for idle-reap), `collected` bit, ring-feed-all-turns, interrupt-on-distill finalize, bg timer/listener handles | 2,4,5,6,7 |
| `codex-broker/src/mcp/manager.mjs` | `spawn()` (pure async, no waitForIdle), `await()`, idle-GC default-on after-completion reap + reap-persist, completion/gate/death frame push + dedupe, `DEFAULT_MAX_HANDLES=1024`, delete `rejectOpenGates` auto path + `INJECT_DEFERRED` blocking branch | 1,3,4,5,6,7 |
| `codex-broker/src/mcp/tools.mjs` | `codex_spawn` (renamed) + `codex_await` tool defs, running/gated/completed render branches, `push_filter`/`handle` params | 1,3 |
| `codex-broker/src/mcp/_build-server.mjs` | register `codex_await`, "ten tools" prose, `codex_spawn` description (spawn + gate-yield + use codex_await) | 1,3 |
| `codex-broker/src/mcp/manager.mjs` `ThreadRegistry` | store `lastFinalizedSnapshot` on reap-persist | 6 |
| `plugins/codex-subagent/.claude-plugin/plugin.json` | `MAX_HANDLES.default` 8→1024 + description | 7 |
| `plugins/codex-subagent/docs/ARCHITECTURE.md` | §3/§4/§6 sync (spawn semantics, push/gate, 1024) | 8 |
| `codex-broker/scenarios/*.mjs` + `test-selfcheck.mjs` | `$0` contract tests per AC; tool-name-set assertions | all |

**Sequencing rationale:** Task 1 (rename + `codex_await` skeleton) unblocks the tool surface and drift-guard. Task 2 (accumulator on handle) is the enabling refactor everything else reads/writes. Tasks 3–7 layer on it (await semantics → spawn-async → gate-yield → reclaim/persist → max-handles). Task 8 syncs docs. Each task ends green with re-vendor.

---

## Task 1: Rename codex_delegate→codex_spawn + add codex_await tool skeleton

**Files:**
- Modify: `codex-broker/src/mcp/tools.mjs` (rename `codex_delegate`→`codex_spawn`; add `codex_await` def)
- Modify: `codex-broker/src/mcp/manager.mjs` (rename method `delegate()`→`spawn()`; add stub `await(handle, attachTimeoutMs)` throwing "not implemented" — replaced in Task 3)
- Modify: `codex-broker/src/mcp/_build-server.mjs` (register `codex_await`; "nine tools"→"ten tools"; `codex_spawn` description)
- Modify: `codex-broker/scenarios/mcp-tools-contract.mjs:414,420` (tool-name-set string)
- Modify: `plugins/codex-subagent/test-selfcheck.mjs:56,60-61` (tool-name-set string)

**Interfaces:**
- Produces: MCP tool `codex_spawn` (was `codex_delegate`, same params for now), MCP tool `codex_await` (registered, handler delegates to `manager.await`), `manager.spawn(opts)` (renamed, still blocking until Task 5), `manager.await(handle, attachTimeoutMs)` (stub).

- [ ] **Step 1: Update the tool-name-set assertion tests FIRST (they will fail → drives the rename)**

In `codex-broker/scenarios/mcp-tools-contract.mjs` line ~414 and ~420, change the expected sorted string to:
```js
check("exactly the 10 codex_* tools are exposed", names.join(",") === "codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop");
```
In `plugins/codex-subagent/test-selfcheck.mjs` line ~56 comment "9-tool"→"10-tool" and line ~60-61:
```js
"registers exactly the 10 codex_* tools",
toolNames.slice().sort().join(",") === "codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop"
```

- [ ] **Step 2: Run to confirm failure**

Run: `bun plugins/codex-subagent/test-selfcheck.mjs`
Expected: FAIL — boot-smoke "10 codex_* tools" mismatch (still 9 named codex_delegate).

- [ ] **Step 3: Rename in `tools.mjs`**

Rename the `codex_delegate` tool object `name:"codex_delegate"`→`name:"codex_spawn"` and its handler call `manager.delegate(a)`→`manager.spawn(a)`. Add a new tool object (insert so registry order doesn't matter — assertion sorts):
```js
{
  name: "codex_await",
  description: "Block up to attach_timeout_ms for a codex_spawn handle's in-flight distilled turn to finish, and return its distilled final message. Idle (no in-flight distilled turn) returns immediately (snapshot or {status:idle}); an open gate returns {status:'gated'} for you to codex_answer. TaskOutput-equivalent.",
  params: {
    handle: STR("The codex handle from codex_spawn.", { required: true }),
    attach_timeout_ms: NUM("Max ms to block on an in-flight distilled turn (default 30000).")
  },
  handler: async (a = {}) => {
    try { return text(formatAwait(await manager.await(a.handle, a.attach_timeout_ms))); }
    catch (error) { return text(`[codex_await failed] ${errMsg(error)}`); }
  }
}
```
Add a `formatAwait(r)` helper near `formatEvents` rendering the union `{status, text?, gate_id?, from_turn?, tokens?, errors?}`.

- [ ] **Step 4: Rename method in `manager.mjs` + add stub**

Rename `async delegate(opts = {})`→`async spawn(opts = {})`. Add:
```js
async await(handleId, attachTimeoutMs) {
  throw new Error("codex_await not yet implemented (Task 3)");
}
```

- [ ] **Step 5: Update `_build-server.mjs` (both vendored copies via source)**

In `codex-broker/src/mcp/_build-server.mjs` change the server-instructions prose "nine tools:"→"ten tools:", rename `codex_delegate runs a one-shot blocking task and returns only codex's final answer`→`codex_spawn starts a distilled turn and returns a handle immediately (async); codex_await blocks to collect its distilled result`. (sync-core copies to the plugin side.)

- [ ] **Step 6: Re-vendor + run drift-guard + tool tests**

Run: `bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS — 10-tool assertions green, drift-guard green. (`manager.await` stub not yet exercised.)

- [ ] **Step 7: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/tools.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/src/mcp/_build-server.mjs claude-remote-3rd/codex-broker/scenarios/mcp-tools-contract.mjs plugins/codex-subagent/test-selfcheck.mjs plugins/codex-subagent/mcp/
git commit -m "refactor(codex): rename codex_delegate→codex_spawn, register codex_await skeleton"
```

---

## Task 2: Handle-side distill accumulator (two slots + distillTurn + ring-feed-all)

**Files:**
- Modify: `codex-broker/src/mcp/handle.mjs` (`_onEvent` accumulation, two storage slots, `distillTurn` lifecycle)
- Modify: `codex-broker/src/mcp/manager.mjs` `spawn()` (arm `distillTurn` at inject; drop the local closure accumulator)
- Test: `codex-broker/scenarios/spawn-accumulator-contract.mjs` (new)

**Interfaces:**
- Produces on `McpCodexHandle`: `armDistillTurn()` (clears `liveAccumulator`, sets `distillTurn=true`), `finalizeDistillTurn()` (copies live→`lastFinalizedSnapshot`, sets `distillTurn=false`) called from `_onEvent` on TURN_COMPLETED, getters `distillTurn:boolean`, `lastFinalizedSnapshot:{text,from_turn,tokens,errors}|null`, `liveAccumulator`. Ring buffer still fed for ALL turns (unchanged path).

- [ ] **Step 1: Write failing test — accumulator captures a distilled turn, ring still peekable**

`codex-broker/scenarios/spawn-accumulator-contract.mjs`:
```js
// arm a distilled turn, feed MESSAGE events, TURN_COMPLETED → snapshot holds joined text + from_turn;
// ring buffer (poll) ALSO returns the raw messages (not gated by distillTurn).
// Assert: handle.lastFinalizedSnapshot.text === "hello\nworld"; handle.lastFinalizedSnapshot.from_turn === "t1";
// Assert: handle.poll() still yields the two [message] events (ring fed for distilled turn too).
// Assert: after arm of turn B, lastFinalizedSnapshot (S_A) is NOT destroyed until B completes.
```
(Use the existing fake-session helper pattern from `mcp-tools-contract.mjs`; drive `session.onNotification` with agentMessage + turn/completed shapes, or call `handle._onEvent` directly with neutral EVENT objects.)

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/spawn-accumulator-contract.mjs`
Expected: FAIL — `armDistillTurn`/`lastFinalizedSnapshot` undefined.

- [ ] **Step 3: Implement two-slot accumulator in `handle.mjs`**

In the `McpCodexHandle` constructor add: `this.distillTurn = false; this.liveAccumulator = { messages: [], errors: [], tokens: null, from_turn: null }; this.lastFinalizedSnapshot = null;`. Add `armDistillTurn(turnId)` (reset `liveAccumulator`, set `from_turn=turnId`, `distillTurn=true`) and `finalizeDistillTurn()` (`lastFinalizedSnapshot = {text: this.liveAccumulator.messages.join("\n").trim(), from_turn, tokens, errors:[...]}`; `distillTurn=false`). In the existing `_onEvent(event)` (keep the ring-buffer write UNCHANGED, above/below), add: if `distillTurn`, accumulate `EVENT.MESSAGE`→messages, `EVENT.ERROR`→errors, `EVENT.TOKEN_USAGE`→tokens; on `EVENT.TURN_COMPLETED` call `finalizeDistillTurn()`. Do NOT gate the ring write on `distillTurn`.

- [ ] **Step 4: Wire arm at inject in `manager.spawn()`; delete the local closure**

In `spawn()`, after obtaining the handle+turnId, replace the old `session.onEvent((e)=>{messages.push…})` closure with `handle.armDistillTurn(turnId)` before/at inject. (Blocking wait stays until Task 5.)

- [ ] **Step 5: Run test to verify pass + re-vendor + full selfcheck**

Run: `bun codex-broker/scenarios/spawn-accumulator-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/spawn-accumulator-contract.mjs plugins/codex-subagent/mcp/
git commit -m "feat(codex): handle-side two-slot distill accumulator, ring fed for all turns"
```

**Covers:** AC4c (two-slot no-loss), AC17 (ring fed for distilled turn), part of AC6.

---

## Task 3: codex_await semantics (idle-return, distillTurn predicate, gated, partial-on-death, collected)

**Files:**
- Modify: `codex-broker/src/mcp/manager.mjs` (`await()` real impl using a private TURN_COMPLETED listener race — NEVER `waitForIdle`)
- Modify: `codex-broker/src/mcp/handle.mjs` (`collected` bit set only on completed return; private-listener registration for cleanup)
- Test: `codex-broker/scenarios/await-contract.mjs` (new)

**Interfaces:**
- Consumes: `handle.distillTurn`, `handle.lastFinalizedSnapshot`, `handle.liveAccumulator` (Task 2).
- Produces: `manager.await(handle, attachTimeoutMs) → {status:"completed"|"completed-with-errors"|"running"|"gated"|"idle"|<death>, text?, from_turn?, tokens?, errors?, gate_id?, action?, prompt?, handle}`. Sets `handle.collected=true` ONLY when returning a finalized snapshot (`completed`).

- [ ] **Step 1: Write failing tests (one per branch)**

`await-contract.mjs` cases (spec §3.2 / §5):
```
// AC3  idle+snapshot → immediate {status:"completed", text, from_turn}; idle+no-snapshot → immediate {status:"idle"}; NEVER blocks (no timer armed).
// AC5b in-flight RAW turn + old snapshot → immediate old snapshot (predicate keys distillTurn, not activeTurnId); no old snapshot → {status:"idle"} (never blocks on raw).
// AC2  in-flight distilled turn, completes within window → {status:"completed", text}; not within window (manual clock) → {status:"running"}.
// AC5  await(running, X); stop the handle at end → assert NO unhandledRejection (private listener, no _idleWaiter leak).
// AC10 connectionDead → returns partial snapshot + death status (NOT via _live throw).
// SEAM-2: running/gated/idle returns do NOT set handle.collected; only a completed-snapshot return sets it.
```

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/await-contract.mjs`
Expected: FAIL — `manager.await` still the Task-1 stub.

- [ ] **Step 3: Implement `manager.await()`**

```js
async await(handleId, attachTimeoutMs) {
  const handle = this.handles.get(handleId);
  if (!handle) throw new Error(`unknown codex handle: ${handleId} — use codex_resume(thread_id/label) to revive a reclaimed thread.`);
  if (this.connectionDead) return { ...handle.snapshotOrPartial(), status: "connection-dead", handle: handleId };
  // idle or in-flight RAW → immediate (predicate keys distillTurn, NEVER activeTurnId)
  if (!handle.distillTurn) {
    const snap = handle.lastFinalizedSnapshot;
    if (snap) { handle.collected = true; return { status: snap.errors?.length ? "completed-with-errors" : "completed", ...snap, handle: handleId }; }
    return { status: "idle", handle: handleId };
  }
  if (handle.openGate) return { status: "gated", ...handle.openGate, handle: handleId }; // Task 4 sets openGate
  // in-flight distilled: private TURN_COMPLETED listener race (NO waitForIdle → no _idleWaiter leak)
  const ms = Number.isFinite(attachTimeoutMs) && attachTimeoutMs > 0 ? attachTimeoutMs : 30_000;
  const done = await handle.raceTurnCompletion(ms); // resolves "completed"|"running"|"gated" (Task 4)
  if (done === "completed") { const snap = handle.lastFinalizedSnapshot; handle.collected = true; return { status: snap.errors?.length ? "completed-with-errors":"completed", ...snap, handle: handleId }; }
  if (done === "gated") return { status: "gated", ...handle.openGate, handle: handleId };
  return { status: "running", handle: handleId };
}
```
Add `handle.raceTurnCompletion(ms)` (private `session.onEvent` subscription + `setTimeout(ms)` race, resolves on TURN_COMPLETED→"completed" / gate→"gated" / timer→"running"; **unsubscribes and clears timer on resolve**; registered so `stop()` can clean it) and `handle.snapshotOrPartial()` (returns `lastFinalizedSnapshot` else `{text: liveAccumulator.messages.join("\n").trim(), from_turn, tokens, errors}`).

- [ ] **Step 4: Run to verify pass + re-vendor + selfcheck**

Run: `bun codex-broker/scenarios/await-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS (gated branch uses a hand-set `handle.openGate`; full gate wiring lands Task 4).

- [ ] **Step 5: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/scenarios/await-contract.mjs plugins/codex-subagent/mcp/
git commit -m "feat(codex): codex_await — idle-return, distillTurn predicate, gated/partial/collected"
```

**Covers:** AC2, AC3, AC5, AC5b, AC6, AC9, AC10, SEAM-2 collected.

---

## Task 4: Gate-yield — delete auto-decline, pin + surface (BLOCKER of the whole redesign)

**Files:**
- Modify: `codex-broker/src/mcp/handle.mjs` (on REQUIRES_ACTION: set `openGate`, pin — extend/pause heartbeat, no `rejectOpenGates`; watchdog tier-1 gate-kill DELETED; tier-2 exemption also honors gated-pin)
- Modify: `codex-broker/src/mcp/manager.mjs` (`spawn()` no longer auto-declines; push gate frame; delete `REQUIRES_ACTION → rejectOpenGates` path)
- Test: `codex-broker/scenarios/gate-yield-contract.mjs` (new)

**Interfaces:**
- Produces: `handle.openGate:{gate_id,action,prompt}|null`; `handle.raceTurnCompletion` resolves "gated" when `openGate` set; watchdog no longer reaps a gated handle. `manager` push a gate frame via `notify` seam.

- [ ] **Step 1: Write failing tests (AC11 four branches + regression反证)**

`gate-yield-contract.mjs` (spec §2.4 / AC11):
```
// (a) background distilled turn hits gate → gate frame pushed (notify called with gate payload) AND handle pinned:
//     advance watchdog past stalePollMs with the gate open → assert NO rejectOpenGates, NO interrupt (job survives).
// (b) codex_await on the pinned-gate handle → {status:"gated", gate_id, action, prompt}; then codex_answer(approve) → turn resumes → await returns completed.
// (c) codex_send raw turn hits gate → same surface (openGate set, no auto-decline), codex_answer works.
// (d) approval_policy:"never" path → no gate raised, turn completes (pass-through).
// REGRESSION反证: grep/inspect — NO code path calls rejectOpenGates automatically on a gate during a spawn/distill turn.
```

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/gate-yield-contract.mjs`
Expected: FAIL — current `spawn()`/handle still auto-declines (`rejectOpenGates`) and tier-1 kills.

- [ ] **Step 3: Delete auto-decline + implement pin/surface**

In `manager.spawn()`: DELETE the `else if (e.kind === EVENT.REQUIRES_ACTION) { gatesDeclined += …; handle.rejectOpenGates(); }` block. In `handle.mjs` `_onEvent`: on `EVENT.REQUIRES_ACTION` set `this.openGate = {gate_id, action, prompt}` + pin (mark `this.gatedPinned=true`, extend/pause the gate heartbeat so it never self-defaults). In `handle.watchdogTick`: DELETE the tier-1 `hasGate && unattended → rejectOpenGates()+interrupt()` branch entirely; make the tier-2 in-flight exemption honor `distillTurn || gatedPinned` (not `keepAlive`). In `manager`, when a gate surfaces on a background handle, push a gate frame via the notify seam. Clear `openGate`/`gatedPinned` when the gate is answered (`answer()`/`resolveGate`).

- [ ] **Step 4: Run to verify pass + re-vendor + selfcheck**

Run: `bun codex-broker/scenarios/gate-yield-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS. (Watch: existing gate/watchdog tests may need updating to the new no-auto-decline behavior — update them to assert pin+surface, not decline.)

- [ ] **Step 5: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/gate-yield-contract.mjs plugins/codex-subagent/mcp/
git commit -m "feat(codex): gate-yield — delete plugin auto-decline, pin+surface gates to Claude"
```

**Covers:** AC11 (a,b,c,d + 反证). — spec §2.4, invariant 4.

---

## Task 5: codex_spawn goes fully async (delete waitForIdle blocking; always return running)

**Files:**
- Modify: `codex-broker/src/mcp/manager.mjs` (`spawn()` returns immediately; private TURN_COMPLETED listener + death timer; delete `waitForIdle`/`INJECT_DEFERRED` blocking branch)
- Modify: `codex-broker/src/mcp/tools.mjs` (render `{handle,status:"running"}`; add `handle`, `push_filter` params)
- Test: `codex-broker/scenarios/spawn-async-contract.mjs` (new)

**Interfaces:**
- Produces: `manager.spawn(opts) → {handle, thread_id, status:"running"}` ALWAYS (never text/gated/blocking). `opts.handle` = distilled continuation on an idle handle (busy→immediate error). `opts.push_filter` passthrough. On completion, private listener pushes completion frame (Task 6 dedupe/clear-timer).

- [ ] **Step 1: Write failing tests**

`spawn-async-contract.mjs` (AC1, AC4, AC4b, AC4d, AC16):
```
// AC1  spawn({prompt}) → immediate {handle, thread_id, status:"running"} (no waitForIdle call — spy the session); handle stays in map.
// AC4  spawn({handle:h}) on idle h → distilled continuation turn; await(h) later → NEW snapshot; handle not stopped.
// AC4b interleave: spawn({handle}) distilled (await reads), codex_send raw (poll reads, await still returns prior snapshot), spawn({handle}) distilled (await reads new).
// AC4d spawn({handle}) on a BUSY handle → immediate error (no block, no queue, no steer-into-mode); codex_send on busy → turn/steer succeeds.
// AC16 spawn({push_filter:"all"}) → per-agentMessage push; default "gated-only" → only completion/gate frames.
```

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/spawn-async-contract.mjs`
Expected: FAIL — `spawn()` still blocks on `waitForIdle` and returns text.

- [ ] **Step 3: Rewrite `spawn()` to pure-async**

Remove the `await session.waitForIdle(...)` + `INJECT_DEFERRED` blocking branch + the `finally { await this.stop() }`. New flow: resolve/create handle (`opts.handle`→`_live` + idle check, busy→throw; else `start({push:true, push_filter:opts.push_filter, reapMode: opts.keep_alive?"until-stop":"after-completion", label, …passthrough})`), `handle.armDistillTurn(turnId)` at inject, attach a private `TURN_COMPLETED` listener (finalize already done in `_onEvent`; here push completion frame via notify + clear death timer — Task 6), arm a `setTimeout(timeout_ms)` death-backstop, **return `{handle, thread_id, status:"running"}` immediately**. In `tools.mjs` add `handle` + `push_filter` params to the `codex_spawn` def and render only the running shape.

- [ ] **Step 4: Run to verify pass + re-vendor + selfcheck**

Run: `bun codex-broker/scenarios/spawn-async-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS. (Update/retire the old blocking `mcp-*-contract` delegate assertions that expected text return.)

- [ ] **Step 5: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/src/mcp/tools.mjs claude-remote-3rd/codex-broker/scenarios/spawn-async-contract.mjs plugins/codex-subagent/mcp/
git commit -m "feat(codex): codex_spawn is pure async — always returns handle, never blocks"
```

**Covers:** AC1, AC4, AC4b, AC4d, AC16. — spec §2.6 inv1.

---

## Task 6: Reclaim — reapMode, default-on after-completion reap, reap-persist snapshot, death-timer clear + dedupe

**Files:**
- Modify: `codex-broker/src/mcp/handle.mjs` (`reapMode`, `collected`, `isReapEligible()`, death-timer/listener handle refs)
- Modify: `codex-broker/src/mcp/manager.mjs` (idle-GC after-completion reap independent of `reapIdle`; reap-persist to registry; completion-listener clears death timer; (handle,turnId) frame dedupe; interrupt-on-distill finalize)
- Modify: `codex-broker/src/mcp/manager.mjs` `ThreadRegistry` (store `lastFinalizedSnapshot`)
- Test: `codex-broker/scenarios/reclaim-contract.mjs` (new)

**Interfaces:**
- Consumes: `handle.reapMode` ("until-stop"|"after-completion"), `handle.collected`, `handle.lastFinalizedSnapshot`.
- Produces: idle-GC reaps `after-completion` handles post-TURN_COMPLETED even when `reapIdle=false`; persists uncollected snapshot to `ThreadRegistry` before reap; death timer cleared on normal completion; frames deduped by `(handle,turnId)`.

- [ ] **Step 1: Write failing tests**

`reclaim-contract.mjs` (AC3b, AC8, AC12, AC13, AC15):
```
// AC3b spawn({keep_alive:true}) → reapMode "until-stop"; not reaped after completion with reapIdle off. default spawn → "after-completion".
// AC12 after-completion handle: TURN_COMPLETED → reap-eligible; grace OR await-collect(once, completed-return sets collected, does NOT _touch) → idle-GC stops it with reapIdle OFF. Uncollected+about-to-reap → lastFinalizedSnapshot persisted to registry first. until-stop with reapIdle off → NOT reaped.
// AC8  spawn({timeout_ms:X}) turn exceeds X (fire timer) → 2s bounded interrupt + EXACTLY ONE "timeout" frame. Normal completion then advance to timeout → NO second frame, NO interrupt on removed handle (death timer cleared on completion).
// AC13 codex_stop a background handle → death timer no longer fires, private listener unsubscribed.
// AC15 codex_interrupt an in-flight distilled turn → distillTurn reset, snapshot finalized partial, death timer cleared, await no longer stuck on running.
```

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/reclaim-contract.mjs`
Expected: FAIL — `reapMode`/reap-persist/timer-clear/dedupe not present.

- [ ] **Step 3: Implement**

Handle: add `this.reapMode` (set from `start` opts), `this.collected=false`, `isReapEligible(now, idleStaleMs)` (`reapMode==="after-completion" && activeTurnId==null && !gatedPinned && (collected || now-completedAt>=idleStaleMs)`). Manager `_watchdogTick`: for after-completion eligible → reap **regardless of `reapIdle`**; before reaping an uncollected one, `this.registry.upsertSnapshot(thread_id, handle.lastFinalizedSnapshot)`. Completion listener: `clearTimeout(handle.deathTimer)` + push completion frame guarded by a `(handleId,turnId)` seen-set. `stop()`/`teardown()`: clear `deathTimer` + unsubscribe private listener. `interrupt()` on distilled: call `handle.finalizeDistillTurn()` (partial) + clear timer. `ThreadRegistry`: add `upsertSnapshot(thread_id, snap)` writing snap into the entry (temp+rename, same single-writer discipline).

- [ ] **Step 4: Run to verify pass + re-vendor + selfcheck**

Run: `bun codex-broker/scenarios/reclaim-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/handle.mjs claude-remote-3rd/codex-broker/src/mcp/manager.mjs claude-remote-3rd/codex-broker/scenarios/reclaim-contract.mjs plugins/codex-subagent/mcp/
git commit -m "feat(codex): graceful reclaim — reapMode, default-on after-completion reap, reap-persist snapshot, death-timer clear+dedupe"
```

**Covers:** AC3b, AC8, AC12, AC13, AC15. — spec §2.5.

---

## Task 7: MAX_HANDLES 1024 (code constant + plugin.json production source)

**Files:**
- Modify: `codex-broker/src/mcp/manager.mjs` (`DEFAULT_MAX_HANDLES` 8→1024)
- Modify: `plugins/codex-subagent/.claude-plugin/plugin.json` (`MAX_HANDLES.default` 8→1024 + description)
- Test: `codex-broker/scenarios/max-handles-contract.mjs` (new) + a plugin.json assertion in `plugins/codex-subagent/test-selfcheck.mjs`

**Interfaces:**
- Produces: env-unset fallback 1024 (code) AND `plugin.json.MAX_HANDLES.default===1024` (production truth via `.mcp.json` `${user_config.MAX_HANDLES}`).

- [ ] **Step 1: Write failing tests (AC14)**

In `max-handles-contract.mjs`: `envPosInt("CODEX_MAX_HANDLES", DEFAULT_MAX_HANDLES)` with env unset → 1024; opening >8 handles doesn't hit the old cap. In `plugins/codex-subagent/test-selfcheck.mjs` add: `JSON.parse(readFileSync(plugin.json)).configuration.MAX_HANDLES.default === 1024`.

- [ ] **Step 2: Run to confirm failure**

Run: `bun codex-broker/scenarios/max-handles-contract.mjs && bun plugins/codex-subagent/test-selfcheck.mjs`
Expected: FAIL — still 8 both places.

- [ ] **Step 3: Change both**

`manager.mjs`: `const DEFAULT_MAX_HANDLES = envPosInt("CODEX_MAX_HANDLES", 1024);`. `plugin.json`: `"MAX_HANDLES": { … "default": 1024, "description": "…默认 1024。" }`.

- [ ] **Step 4: Verify pass + re-vendor + selfcheck**

Run: `bun codex-broker/scenarios/max-handles-contract.mjs && bun plugins/codex-subagent/scripts/sync-core.mjs && bun plugins/codex-subagent/test-selfcheck.mjs && bun codex-broker/test-selfcheck.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -- claude-remote-3rd/codex-broker/src/mcp/manager.mjs plugins/codex-subagent/.claude-plugin/plugin.json plugins/codex-subagent/mcp/ claude-remote-3rd/codex-broker/scenarios/max-handles-contract.mjs plugins/codex-subagent/test-selfcheck.mjs
git commit -m "feat(codex): raise MAX_HANDLES default to 1024 (code + plugin.json production source)"
```

**Covers:** AC14. — spec §4.1, §4.2.

---

## Task 8: Sync live docs (ARCHITECTURE, ROADMAP, skill, CHANGELOG)

**Files:**
- Modify: `plugins/codex-subagent/docs/ARCHITECTURE.md` (§3 tool table: codex_delegate→codex_spawn + new codex_await + spawn semantics; §4 push: three frames + gate-yield + push-normal; §5/§6: reapMode/reclaim, MAX_HANDLES 1024)
- Modify: `plugins/codex-subagent/docs/ROADMAP.md` + `CHANGELOG.md` (landed entry)
- Modify: `plugins/codex-subagent/skills/driving-codex-subagent/SKILL.md` (spawn/await/send/resume face-selection; "结果用 codex_await"; gate-yield)

**Interfaces:** none (docs only).

- [ ] **Step 1: Update ARCHITECTURE.md §3/§4/§5/§6** per spec §2/§3 (rename, codex_await, gate-yield, push frames, reclaim, 1024). Keep the vendored-source note (§7) accurate.

- [ ] **Step 2: Add CHANGELOG landed entry + ROADMAP status update** (reference the spec + this plan).

- [ ] **Step 3: Update SKILL.md face-selection matrix** — codex_spawn (distilled spawn/continue), codex_await (collect/suspend, idle-returns), codex_send (raw/steer, incl. steering a running background job), codex_resume (revive reclaimed), gate-yield (you answer gates, plugin never auto-declines).

- [ ] **Step 4: Commit**

```bash
git add -- plugins/codex-subagent/docs/ plugins/codex-subagent/skills/driving-codex-subagent/SKILL.md plugins/codex-subagent/CHANGELOG.md
git commit -m "docs(codex): sync ARCHITECTURE/ROADMAP/skill for codex_spawn async parity"
```

**Covers:** spec §4.2 live-doc sync, `sync-live-docs` discipline.

---

## Standing follow-ups (真机 billed, NOT $0 gates — track, do not block)

Add to `plugins/codex-subagent/docs/BACKLOG.md` (spec §5): ① completion/gate frame render attribution on real channel-patched claude top-level; ② whether codex app-server self-defaults an unanswered gate (decides the pin heartbeat upper bound — if it does, extend plugin heartbeat to cover it); ③ reap-persist snapshot survival against real rollout. Each becomes a billed E2E scenario in a later session.

---

## Self-Review (run before handoff)

- **Spec coverage:** AC1→T5, AC2/3/5/5b/6/9/10→T3, AC4/4b/4d→T5, AC4c/17→T2, AC8/13/15/3b/12→T6, AC11→T4, AC14→T7. Every AC mapped. ✅
- **Rename completeness (intercom-sweep):** T1 covers tool name (both), method name, 3 tool-name-set assertion sites, _build-server prose (both copies). Grep `codex_delegate`/`delegate(` after T1 → only intentional (none in code). ✅
- **Gate-yield 反证:** T4 Step 1 includes the "no automatic rejectOpenGates" regression assertion. ✅
- **Type/name consistency:** `armDistillTurn`/`finalizeDistillTurn`/`lastFinalizedSnapshot`/`liveAccumulator`/`raceTurnCompletion`/`snapshotOrPartial`/`reapMode`/`collected`/`gatedPinned`/`openGate`/`isReapEligible`/`upsertSnapshot` used consistently across T2–T6. ✅
- **Placeholder scan:** each task has concrete test intent + implementation code/signatures + exact commands. Where full method bodies are large, the signature + spec-section anchor + test oracle pin the behavior (subagent-driven). ✅
