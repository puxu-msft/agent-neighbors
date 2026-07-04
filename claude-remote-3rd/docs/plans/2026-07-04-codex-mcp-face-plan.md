# Plan — codex-broker's MCP-server face (TDD plan of record)
# 计划 —— codex-broker 的 MCP-server 面（TDD 实施计划）

**Date:** 2026-07-04 · **Status:** Draft (plan — how; awaiting adversarial review) · **Scope owner:** codex-broker
**Implements:** [`docs/specs/2026-07-04-codex-mcp-subagent-face.md`](../specs/2026-07-04-codex-mcp-subagent-face.md) (the what & why)
**Kick-off:** [`docs/plans/2026-07-04-codex-mcp-face-kickoff.md`](2026-07-04-codex-mcp-face-kickoff.md)

> **中文摘要.** 本计划把 spec 的 MCP-server 面（Claude 会话私有、task-scoped、可 steer 的 codex subagent）落成 TDD 实施路线。**关键决策 #1 定为「直驱 CodexSession」(方案 b，MA `codex-driver` 先例)，不走 SubagentRelationship / bus-adapter（方案 a）**——因为 relationship 的单父绑定、别名/setName、bus-ref gate 关联、自由文本应答解析对「单客户端、进程内、结构化工具」面是死重或有损。这与 spec §3.2 / 验收 #7 字面的「thin bus adapter」有偏离，但满足其**意图**（core 原样复用、增量、薄），Phase 5 以 ADR-034 记录该偏离。core（`src/codex/*`）与两个 relationship 状态机保持不改，既有套件仍绿。

---

## 0. Deliverables & guardrails / 交付物与护栏

- **Additive only.** `src/codex/*` (CodexConnection/CodexSession/events/protocol/transport) and `src/relationship/{subagent,peer}.mjs` are read-only reuse. Their existing selfcheck tiers (2,4,6,8,9,10,11,12,13,14) and the MA suite MUST stay green (acceptance #7).
- **New surface** lives under a new `src/mcp/` axis + a stdio entry + a `.mcp.json`. No Redis, no alias, no ensure-deps Redis machinery.
- **Every phase:** `$0` selfcheck tier green → pathspec commit (`git add -- <paths>`; verify with `git log -1`). One billed E2E in Phase 4.
- **Shared-repo git discipline** (parallel sessions): pathspec-only staging, `git diff --cached --name-status` before each commit, conventional commits, verify each write with an independent `git log -1 --format=%h%x20%s`.

## 1. Resolved OPEN DECISIONS / 开放决策落定

### #1 [LOAD-BEARING] Drive shape — **direct CodexSession drive per handle (b)**, NOT relationship+bus-adapter (a)

**Decision:** each `codex_start` handle owns a `CodexSession` and drives it **directly** (subscribe `onEvent` → per-handle buffer; `codex_send`→`session.inject`; `codex_answer`→`session.resolveGate`; `codex_stop`→`connection.closeThread`). This is the ratified **MA `codex-driver` precedent** (`managed-agents-api/codex-driver/index.ts`: openThread → onEvent forward → mint-own-id gate map → inject/interrupt/resolveGate → closeThread). **We do NOT build a `direct-parent` MessageBusPort adapter and we do NOT instantiate SubagentRelationship-per-handle.**

**Why (b) over (a):**
1. **Structured gate answering is native to (b), lossy in (a).** OPEN DECISION #3 requires a *stable handle-scoped* gate id the model round-trips, with structured decisions. (b) mints its own id and calls `resolveGate(jsonrpcGateId, buildGateResult(actionType, decision))` directly — structured. (a) would route the gate through `SubagentRelationship._askParent` → a **free-text** `[codex needs approval] …` bus message, and answer it by injecting a free-text `"yes"`/`"no"` that `answerGateFromReply` re-parses (`/^(y|yes|approve…)/`). `USER_INPUT` collapses to a single free-text answer (`userInputResult({ [qid]: [body] })`) — structured multi-question input is destroyed. A tool face should not launder structured decisions through free text.
2. **The relationship's machinery is dead weight here.** `SubagentRelationship` exists to solve *intercom-topology* problems: single-parent binding (first sender wins; reject non-parent), alias `setName`, and bus-ref gate correlation. The MCP face has exactly ONE in-process client (the calling Claude session) reachable only over an in-process buffer — there is no "other sender" to reject, no alias to name a thread with, and no bus ref to correlate on. All of that code would be fabricated-parent scaffolding around a no-op.
3. **A `direct-parent` bus adapter consumed by nothing is dead code.** The `MessageBusPort` abstraction only earns its keep if a relationship consumes it. Under (b) nothing does, so building `DirectParentBus` (register/beat/listPeers no-ops) would add an unused indirection layer — a YAGNI violation whose only payoff is "we imported subagent.mjs," which is negative value given point 2.
4. **(S) is still inherited from the unchanged core.** The steer mechanism IS `CodexSession.inject()` (running→`turn/steer`, idle→`turn/start`); the relationship merely *calls* it. (b) calls the same `inject()` directly (as MA does). So the spec's "(S) is inherited, not invented" holds — inherited from `CodexSession`, not from the relationship wrapper.
5. **Core unchanged, suites green (acceptance #7).** (b) touches neither `src/codex/*` nor the relationship files; tiers 4/9 (subagent/peer) and the MA suite are untouched.

**Divergence flag.** Spec §3.2 and acceptance #7 describe the additive piece as "a new thin bus adapter mapping `send`→buffer / `codex_poll`→drain." (b) satisfies that **intent** (a thin per-handle event→buffer that `codex_poll` drains; `codex_send` enqueues an inject) but not its **letter** (it is not a `MessageBusPort` adapter). The kick-off's OPEN DECISION #1 explicitly authorizes (b) as a co-equal option ("Either keeps the core unchanged — the plan just must pick and justify"). Because acceptance #7 is a **spec acceptance criterion**, closing this divergence requires the **spec owner's two-sided sign-off** (this adversarial-review gate + flipping the spec Status with the divergence recorded), NOT merely a self-authored ADR-034. Phase 5 does both: spec-owner sign-off recorded on the spec + ADR-034 for the shipped-shape rationale. ← *This is the sharpest point for adversarial review; challenge it first.*

### #1b Per-session isolation — **structural; inherit the ambient `CODEX_HOME` (project convention: do NOT reset it per session)**

Cross-*session* no-cross-wire is **structural** (two MCP hosts → two OS processes → two `CodexConnection`s → two app-server children, no shared in-process buffer) — that alone meets criterion #4. Spec §5's "per-session `CLAUDE_CONFIG_DIR`/cwd isolation" is the *Claude* side (Claude Code sets `CLAUDE_CONFIG_DIR` per session for the MCP host); the *codex worker* is isolated by its `cwd` (a `codex_start` param) + structural process separation. It does **not** require touching `CODEX_HOME`.

**Confirmed project convention: do NOT reset `CODEX_HOME` per session.** The spawned app-server AND the auth precheck `spawnSync` **inherit the same ambient `CODEX_HOME`** (default `~/.codex`), so `auth.json`/`config.toml` are present and the precheck and child agree — auth works out of the box. Rollout files under `$CODEX_HOME/sessions/` are per-thread-unique (no same-file collision); concurrent `auth.json` token-refresh is codex's own pre-existing concern (the peer/MA faces already share `CODEX_HOME`), not new here. **This makes review NEW-ISSUE #1 a non-issue on the default path.**

**Explicitly out of scope (opt-in only):** a per-session `CODEX_HOME` — a fresh temp home would strip `auth.json` and run unauthenticated. If anyone ever enables it, it MUST seed `auth.json` + `config.toml` from the real home AND point the precheck at that same home. Not done; noted so a future maintainer isn't surprised.

### #2 codex_poll cursor + at-least-once + buffer bound

- **Per-handle append-only buffer of neutral events, each tagged with a monotonic `seq`.** `codex_poll(handle)` returns events with `seq > handle.deliveredSeq` and advances `deliveredSeq` to the max returned (cursor keyed on absolute `seq`, NOT array index, so drop-oldest cannot desync it). No explicit model-side ack round-trip: MCP tool calls are in-process and synchronous, so the intercom-style poll+ack (which exists because Redis handoff can crash between handoff and ack) is unnecessary here. The core's genuine at-least-once property is preserved where it matters — at the **inject** layer (`INJECT_DEFERRED` → `codex_send` reports "deferred, retry", never silently drops).
- **Bound:** the buffer is a ring capped at `MAX_BUFFERED_EVENTS` (default 1000). On overflow, drop-oldest and set a per-handle `droppedCount`; the next `codex_poll` prepends a synthetic `{ kind: "dropped", count }` notice so a slow/never-polling model learns it missed output rather than getting a silent gap. A never-polled handle therefore cannot grow unbounded.
- **Gates are never lost to eviction (review fix).** `requires-action` events enter the SAME buffer in arrival order (so the model sees `output → gate` causally), BUT the gate map (§3) — not the ring — is the source of truth for *answerability*. **Every `codex_poll` re-surfaces all still-open gates from the handle's gate map** (a `{ kind:"requires-action", gate_id, … }` for each unanswered gate), so a gate can never be silently evicted from the ring and leave the turn hanging until it self-declines. Ring drop-oldest may evict *output* events; open gates are re-derived from the map on every poll.

### #3 codex_answer gate correlation (stable handle-scoped id, structured)

- When `session` emits `REQUIRES_ACTION` (the neutral event carries the internal JSON-RPC `gateId` **plus** `raw`; `session.mjs` strips only `method`), the handle **mints a stable id** `g<n>` (per-handle counter) and stores `{ jsonrpcGateId, actionType, raw }` in the handle's `gates: Map`. The buffered event carries `{ kind:"requires-action", gate_id:"g<n>", action_type, prompt, schema }` where **`schema` is a projection of `raw`** — the question ids/options for `USER_INPUT`/`ELICITATION`, so the model can construct a *structured multi-question* answer (this is the concrete payoff that justifies choosing (b) over (a); without it the advantage is only theoretical). **The raw JSON-RPC `gateId` never reaches the model** (only `g<n>` does; mirrors MA minting `sevt_`).
- `codex_answer({ handle, gate_id, decision, input? })` → look up → `session.resolveGate(jsonrpcGateId, buildGateResult(action_type, decision, input))`; delete from map. `buildGateResult` reuses `protocol.mjs` builders (`approvalResult`/`permissionsResult`/`userInputResult`/`elicitationResult`) — the same small translator MA already ships. For `USER_INPUT`, `input` is answers keyed by the question ids surfaced in `schema`.
- **Stale gate (MA C1 precedent):** `resolveGate` returns `false` if the gate already self-defaulted (timeout) or the thread was torn down. `codex_answer` then returns a clear "gate `g<n>` already resolved/expired (a safe default was applied); the turn has moved on" — never a silent no-op, never a hung tool call.
- **Generous gate timeout (review fix).** The core's `DEFAULT_GATE_TIMEOUT_MS` is 120s — too short for a poll→answer cadence; gates would self-decline mid-conversation. The manager opens every thread with `openThread({ gateTimeoutMs })` set to a generous value (mirror MA's 30 min, `codex-driver/index.ts:17`) so the model's answer wins the race against codex's self-decline.
- **decision shape:** `decision: "approve" | "decline"` for approval/permissions/elicitation; `input` (structured object) carries `user-input` answers keyed by question id. Keep the tool schema small; richer per-action fields are additive later.

### #4 Death handling — **fail-loud-next-call + respawn-on-next-codex_start** (via a synchronous manager flag, NOT transport rejection)

- **Critical correctness (review fix):** the transport does **not** self-guard post-death calls. `handleExit` (transport.mjs:217-226) rejects only *in-flight* pending and is one-shot; it **never sets `client.closed = true`**, and `request()` guards only on `closed` (transport.mjs:85). So a **new** RPC issued after death would `pending.set` + write to dead stdin and **hang forever** — the exact invariant violation to avoid. Therefore the manager MUST NOT rely on transport rejection for post-death calls.
- **Mechanism:** on connect, the manager wires `client.exitPromise.then(() => { this.connectionDead = true })` (synchronous flag). **Every `codex_*` tool handler checks `connectionDead` at the boundary BEFORE issuing any client RPC** and, if set, fails loudly: "codex app-server died; call `codex_start` to respawn." In-flight calls at the moment of death still fail loud via `handleExit`'s pending rejection (fine); *subsequent* calls fail loud via the flag (the fix).
- Held gates on dead threads are already rejected by the core's `session.close()` reject-all; the manager also clears its handle map.
- The **next `codex_start`** clears the flag and lazily respawns a fresh app-server + fresh thread. Task-scoped threads have nothing to resume, so there is **no reconnect/resume** machinery (unlike daemon ADR-032 reconnect or MA ADR-033 auto-restart). Recommend this posture explicitly; it is the spec §5 "most likely."

### #5 Dependency bootstrap + distribution — **in-tree `.mcp.json` running the module via `bun`, deps `bun install`-ed locally; marketplace-plugin packaging (with ensure-deps) is an explicitly-scoped follow-up**

- codex-broker currently has **zero** third-party deps (pure Bun/node + vendored transport). The MCP server needs `@modelcontextprotocol/sdk` + `zod`. **Distribution decision (review fix — pinned now, not deferred):** this iteration ships the face as an **in-tree module registered via a project/module `.mcp.json`** that runs `bun <root>/src/mcp/server.mjs`, with the two deps declared in `codex-broker/package.json` and `bun install`-ed into `codex-broker/node_modules`. Direct imports; NO `_deps.mjs` createRequire shim, NO `CLAUDE_PLUGIN_DATA` ensure-deps, NO Redis. This is the honest fit for the **actual first consumer** — a Claude session working *in this repo* — and is what makes acceptance #1 demonstrable here.
- **Reconciliation with acceptance #1 ("only the MCP plugin installed").** For an in-tree module, "installed" = the `.mcp.json` is registered and `bun install` has run (documented in the README run/verify line). **Full marketplace-plugin packaging** (a `plugins/` entry + `.claude-plugin/plugin.json` + the intercom-style ensure-deps bootstrap, needed because marketplace-cache copies have **no** in-tree `node_modules` — which is gitignored) is a **deliberately-scoped follow-up**, recorded in ADR-034 with the boundary and rationale. Not cargo-culting intercom's ensure-deps now is correct *because* we run in-tree; it becomes in-scope only if/when marketplace-packaged.

## 2. File layout / 文件布局

New, under `codex-broker/` (paths from inside the module):

| File | Role |
|---|---|
| `src/mcp/handle.mjs` | Per-handle direct-drive translator: owns a `CodexSession`, `onEvent`→ring buffer (`seq`/cursor/`dropped`), gate map (stable id→{jsonrpcGateId,actionType,raw}). Methods: `send(text)`, `poll()`, `answer(gateId,decision,input)`, `interrupt()`, `stop()`. |
| `src/mcp/manager.mjs` | Handle manager: lazy `CodexConnection` (one per MCP host/session), auth precheck (fail-loud), `codex_start/stop`, `connectionDead` flag + respawn, teardown (`connection.close()` reaps child). Owns handleId→handle map; enforces no cross-handle wire. |
| `src/mcp/tools.mjs` | The 6 `codex_*` tool contracts (names, zod schemas, handlers) as thin translation over `manager`. Pure; unit-testable without a server. |
| `src/mcp/server.mjs` | stdio MCP entry: `buildServer()` registers the 6 tools, `connect(StdioServerTransport)`, wire `exitOnDisconnect` (teardown connection on disconnect → no orphan). Bun-run target of `.mcp.json`. |
| `src/mcp/_exit-on-disconnect.mjs` | **Vendored + adapted** from intercom's node:-zero-dep stdin/onclose reaper (codex-broker is "self-contained, not bound to intercom" — vendor, don't cross-import), with a provenance comment. **Critical adaptation (review fix):** intercom's `bye()` calls `process.exit(0)` *synchronously* because it has no child to reap; the codex face DOES — `connection.close()` is **async** (SIGTERM→SIGKILL escalation, transport.mjs:236-269). So `bye` is made `async`: `await manager.teardown()` (which awaits `connection.close()`) in a `try/finally` BEFORE `process.exit(0)`. The close is bounded (5s + 2s escalate), so the await is safe; a synchronous byte-copy would orphan the app-server child and fail acceptance #5. |
| `mcp/.mcp.json` (or documented snippet) | Registers a `codex` stdio server → `bun <root>/src/mcp/server.mjs`, per-session env (cwd; optional per-session `CODEX_HOME`/`CLAUDE_CONFIG_DIR` for isolation). Minimal plugin manifest only if marketplace registration is required this iteration (else deferred). |
| `scenarios/mcp-handle-contract.mjs` | Phase-1 `$0` contract (fake client → session → handle). |
| `scenarios/mcp-tools-contract.mjs` | Phase-2 `$0` contract (fake connection → manager → tools). |
| `scenarios/e2e-mcp-subagent.mjs` | Phase-4 billed E2E (gated by `CODEX_BROKER_E2E_BILL=1`). |

Edited (additive): `test-selfcheck.mjs` (+ new tiers), `codex-broker/package.json` (+deps, +`bun install` lockfile), and Phase-5 living docs.

## 3. Tool surface (finalized contracts) / 工具面（定稿契约）

All handlers return `{ content:[{ type:"text", text }] }` (mirroring intercom); text is a compact human+machine-readable block.

| Tool | Params | Behavior |
|---|---|---|
| `codex_start` | `{ cwd?, model?, sandbox?, approval_policy? }` | Auth precheck first via `spawnSync("codex", ["login","status"])` (the ratified `bin.mjs:36-45` precedent — a CLI check independent of the app-server; catches unauth loudly BEFORE spawning, no billed turn) — run against the **same `CODEX_HOME`** the app-server will use (§1b). Then lazy-spawn app-server on first call, `connection.openThread({ gateTimeoutMs, threadOptions: { model, sandbox, approvalPolicy } })` — **`model`/`sandbox`/`approval_policy` MUST nest under `threadOptions:`**, not spread at top level: `session.start()` reads `this.opts.threadOptions` (session.mjs:117), so top-level spread would be silently dropped (review NEW-ISSUE #2). Returns `{ handle }` (stable handle id). Capability **(L)**. |
| `codex_send` | `{ handle, text }` | `handle.send(text)` → `session.inject`: idle→`turn/start`, running→`turn/steer`. Branches ALL THREE `inject()` outcomes (session.mjs:146/159/161): `turnId`→ok; `INJECT_DEFERRED`→"deferred (non-steerable compact/review turn); retry after the current turn"; **thrown** steer failure (e.g. `expectedTurnId` mismatch when the turn completed between poll and steer)→a distinct loud error, not "retry". Capability **(S)**. |
| `codex_poll` | `{ handle }` | Drain buffered neutral events since last poll (assistant output, turn lifecycle, token pressure, `dropped` notice) + re-surface all still-open gates from the gate map (§2). Advances the per-handle cursor. |
| `codex_answer` | `{ handle, gate_id, decision, input? }` | Resolve a held gate via the stable id. Stale→clear "already resolved/expired" message. |
| `codex_interrupt` | `{ handle }` | `session.interrupt()` (`turn/interrupt`; cancels the active turn, keeps the thread). |
| `codex_stop` | `{ handle }` | `handle.stop()`: best-effort `session.interrupt()` FIRST (cancel any active turn so a mid-turn stop doesn't orphan a billed generation on the shared app-server — `codex-driver` comment index.ts:103-104), then reject held gates + `connection.closeThread(threadId)` (LOCAL detach; **app-server child survives**). Frees the handle slot. |

## 4. Consumer-correctness invariants → test assertions / 不变量 → 测试断言

| Invariant (kick-off) | Where asserted |
|---|---|
| `codex_send` deferral surfaces "retry", not a hard error, on a non-steerable turn | `mcp-handle-contract` (fake `INJECT_DEFERRED` via non-steerable steer response) |
| Every held gate answered or safe-defaulted on stop/teardown | `mcp-handle-contract` (stop rejects held gates) + `mcp-tools-contract` |
| Task-scoped teardown EXACT: `codex_stop`=`closeThread` only; child survives; next `codex_start` reuses same child | `mcp-tools-contract` (fake connection asserts `closeThread` called, `close` NOT; reuse) + **billed E2E asserts same pid** (acceptance #6) |
| No cross-handle wire (two handles: isolated buffers + gate maps) | `mcp-tools-contract` (two handles, disjoint events/gates) |
| No orphan: disconnect reaps app-server child | `close-lifecycle`-style assertion that `server` disconnect → `connection.close()` invoked (acceptance #5); billed E2E confirms real reap |
| Two concurrent sessions → isolated app-servers | structural (2 MCP hosts → 2 connections) + per-session `CODEX_HOME` (§1b); note in tools-contract + E2E (acceptance #4) |
| Post-death: a NEW tool call fails loud (not hang) via `connectionDead` flag; next `codex_start` respawns | `mcp-tools-contract` (fake connection resolves `exitPromise` → assert next call errors synchronously, not pending; then start respawns) |
| MCP disconnect awaits async `manager.teardown()` before `process.exit` | `mcp-tools-contract`/server smoke (assert `bye` awaits teardown → `connection.close` invoked before exit) |
| Structured gate: `requires-action` carries `schema`; `codex_poll` re-surfaces open gates; stale answer → clear message | `mcp-handle-contract` (multi-question user-input; evict-then-repoll re-surfaces gate; answer-after-timeout → "expired") |
| `codex_stop` interrupts an active turn before detaching | `mcp-handle-contract` (running turn → stop asserts `interrupt()` then `closeThread`) |

## 5. Phases / 阶段

**Phase 0 — this plan.** Adversarial review (attack OPEN DECISION #1 first) → two-sided closure → commit `docs/plans/2026-07-04-codex-mcp-face-plan.md`.

**Phase 1 — `src/mcp/handle.mjs` + `scenarios/mcp-handle-contract.mjs`.** RED→GREEN: buffer/cursor/dropped, gate mint+structured answer, `INJECT_DEFERRED`→deferred, stop rejects gates. New selfcheck **Tier 15**. Commit.

**Phase 2 — `src/mcp/manager.mjs` + `src/mcp/tools.mjs` + `scenarios/mcp-tools-contract.mjs`.** Lazy connection (fake), auth precheck (injectable), 6 tools, death→fail-loud→respawn, `codex_stop` child-survives + reuse, two-handle isolation. **Tier 16**. Commit.

**Phase 3 — `src/mcp/server.mjs` + vendored `_exit-on-disconnect.mjs` + `mcp/.mcp.json` + `package.json` deps.** `$0` smoke: import `buildServer()`, assert the 6 tool names register and disconnect→teardown wiring exists (no real codex). Fold into **Tier 16/17**. Commit (incl. lockfile).

**Phase 4 — `scenarios/e2e-mcp-subagent.mjs` (billed, gated).** Real `codex_start`→`codex_send` mid-turn steer→`codex_answer` a real gate→`codex_stop`; assert app-server pid survives `codex_stop` and a second `codex_start` reuses the same pid (acceptance #6). Run once (~$0.3) on my own channel. Commit.

**Phase 5 — living docs.** Spec Status Draft→Accepted; write **ADR-034** (shipped shape + divergences: direct-drive-not-bus-adapter, deps-not-ensure-deps, fail-loud-next-call death posture); update `codex-broker/README` (Layout + a run/verify line for the 4th face), `ROADMAP.md` (Near-term→Shipped), `CHANGELOG.md`, `docs/decisions/README.md`. Commit.

## 6. Verify (per phase + end) / 验证

- `bun test-selfcheck.mjs` ($0, all tiers incl. new) green; `bun test` in `managed-agents-api/` green (MA imports `src/codex/`).
- Phase 4 billed E2E once, gated.
- Adversarial review at each phase boundary + a merged-state closeout review before "done"; **two-sided closure** (return to the SAME reviewer to confirm AGREED-RESOLVED) — never self-certify.

## 7. Risks (post-review, with resolutions folded in) / 风险（已并入复审修复）

- **R1 — divergence from spec letter (#1).** Resolved-plan: ADR-034 + **spec-owner two-sided sign-off** (not ADR alone) that intent (core-unchanged/additive/thin) holds and structured-gate correctness is a strict win.
- **R2 — post-death tool call HANGS (HIGH, review-found).** Root cause: transport `handleExit` never sets `closed` and is one-shot, so a *new* post-death `request()` neither errors nor gets rejected. **Resolution:** manager sets `connectionDead` synchronously off `client.exitPromise`; every tool handler checks it at the boundary before any client RPC (§1 #4). Do NOT rely on transport rejection for post-death calls.
- **R3 — MCP disconnect orphans the child (HIGH, review-found).** Root cause: intercom's `bye()` `process.exit(0)` is synchronous; `connection.close()` is async. **Resolution:** vendored `exitOnDisconnect` `bye` is `async` and awaits `manager.teardown()` before exit (§2). Billed E2E confirms real reap (acceptance #5).
- **R4 — structured-gate advantage not delivered / dropped gate auto-declines (MED-HIGH, review-found).** **Resolution:** buffered `requires-action` carries a `schema` projection of `raw` (question ids/options), and `codex_poll` re-surfaces open gates from the gate map so eviction can't strand a gate (§2/§3).
- **R5 — gate self-declines at 120s.** **Resolution:** `openThread({ gateTimeoutMs })` generous (mirror MA 30 min) (§3).
- **R6 — `codex_stop` mid-turn burns tokens.** **Resolution:** `session.interrupt()` before `closeThread` (§3).
- **R7 — buffer bound desync.** Cursor keyed on absolute `seq`, not array index; `dropped` notice carries count; contract test drives overflow (§2).
- **R8 — per-session app-server collision (acceptance #4).** Structural isolation + explicit per-session `CODEX_HOME` (§1b), not "optional."
- **R9 — distribution vs acceptance #1.** In-tree `.mcp.json` + `bun install` this iteration; marketplace-plugin + ensure-deps is a scoped follow-up recorded in ADR-034 (§1 #5).

## 8. Adversarial-review closure log / 对抗复审闭环记录

Round 1 (plan draft) — reviewer verdict: **OPEN DECISION #1 sound & authorized (do not reopen)**; 2 HIGH + several MED must-fixes. All folded into this revision: R2 (death flag), R3 (async exit), R4 (gate `schema` + re-surface), R5 (gateTimeoutMs), R6 (stop-interrupt), R9 (distribution pinned), auth-precheck-via-CLI, `codex_send` 3-outcomes, `#1b` isolation, wording ("never reaches the model", spec-owner sign-off).

Round 2 (same-scope re-adjudication) — **all 12 Round-1 findings AGREED-RESOLVED, each verified against source** (not prose). Two NEW issues surfaced, both downstream of Phase 1, now folded in: **NEW-ISSUE #1 (MED)** — per-session `CODEX_HOME` would strip auth; **confirmed a non-issue on our default path**: project convention is to NOT reset `CODEX_HOME` per session, so the app-server + precheck inherit the ambient home (auth intact); criterion #4 holds structurally regardless (§1b). Per-session `CODEX_HOME` is explicitly out of scope (opt-in, auth-seeding required). **NEW-ISSUE #2 (LOW)** — `openThread` params must nest under `threadOptions:` (session.mjs:117); resolved in §3 `codex_start`. Verdict: **GO for Phase 1** (`handle.mjs` scope touches neither auth/`CODEX_HOME` nor `openThread` shaping); done + green (Tier 15).
