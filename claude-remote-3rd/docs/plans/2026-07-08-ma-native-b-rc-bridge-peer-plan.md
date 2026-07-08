# Plan — B: rc-bridge worker as a first-class peer
# 计划 —— B:rc-bridge worker 成为一等 peer

Executes the Accepted spec [`../specs/2026-07-08-ma-native-b-rc-bridge-peer.md`](../specs/2026-07-08-ma-native-b-rc-bridge-peer.md) (BP1–BP9) subagent-driven. Paths span THREE components: [`ccr-ingress/`](../../ccr-ingress/), [`rc-bridge/`](../../rc-bridge/), [`managed-agents-api/`](../../managed-agents-api/). Shared-worktree git: **pathspec-only** commits (`git add -- <paths>`, `-m` before `--`), never `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit's staged set with `git diff --cached --name-status`.

## Ordering principle — test the lower member first
Per the root pkg layering (`rc-bridge → ccr-ingress`; ma-api injects the engine), build **bottom-up** so each layer's contract is green before the layer above depends on it: **Phase 1 = ccr-ingress spawn contract** (the leaf both `spawnWorker`s share) → **Phase 2 = rc-bridge handoff** (work-item → `/work/poll` → orchestrator) → **Phase 3 = ma-api dispatch + identity** (the gate widen, `ma:runtime`, reconciliation) → **Phase 4 = billed live E2E** (BP5/BP6). A `$0` snapshot/behaviour test gates every non-live task; the two billed tasks are `CCM_LIVE`/`RC_E2E_BILL` gated (pre-approved).

## Settled facts the plan builds on (do NOT re-derive — from the spike + reviewed spec)
- The `--allowedTools mcp__ma-peers__* --strict-mcp-config` bridge argv alone suppresses the data-plane `can_use_tool` gate (billed-proven, FINDINGS.md; NO data-plane auto-approve needed).
- A callback-capable bridge peer runs in **`allowlist`** config-mode (= isolated dir + allowlist in one; `inherit` is a create-time error for a bridge peer). §4.1a.
- The queue backends carry the work item opaquely, but `/work/poll` (`spawnFieldsFor`) AND the orchestrator's `spawnWorker` currently TRUNCATE — both must be widened (§2 gaps 4/5).
- `spawnArgsFor`/`spawnEnvFor` in `ccr-ingress/src/spawn.mjs` are the SHARED source of truth (the orchestrator imports them); the two `spawnWorker` WRAPPERS only differ in what they thread — do NOT duplicate arg-building (§4.4).
- Bridge reclaim never reaches ma-api's in-proc re-mint; token freshness is the honest two-case model (§4.6), NOT a re-mint fiction.
- `resolveCaller` is transport-independent; the token→`caller:worker` link is proven only at BP5 (billed).
- `server.ts` line numbers drift — anchor by SYMBOL (`createSessionInternal`, `spawnCloudWorker`, the `isCloud`/`callbackCapable` locals, `resolveWorkerConfigDir`, `onSessionTerminal`).

## TDD discipline (every task)
Write the failing test FIRST — a behaviour/wire/filesystem oracle, never a self-consistent encode↔decode; template-text byte-pinning forbidden (the `intercom-test-discipline` skill). `$0` fake tier for env/argv/handoff/validation/reconciliation; billed tier only for BP5/BP6. Run the affected member's suite green before commit: `bun test` in `managed-agents-api/`; `bun test && bun scenarios/spawn-contract.mjs && bun test-selfcheck.mjs` in `rc-bridge/`; `bun test-selfcheck.mjs` in `ccr-ingress/`. A cross-agent redis oracle for the live tiers (mirror `test/s5-meshjoin.live.test.ts` / `s5-callback-xagent.live.test.ts`).

---

## Phase 1 — ccr-ingress spawn contract (the shared leaf)

### Task 1.1 — identity env + `--mcp-config` + allowlist in the shared arg-builders
- **Test first** (`ccr-ingress/src/spawn.test.mjs` or the selfcheck): `spawnEnvFor` with an `identity` payload `{remoteSessionId, mcpUrl, workerToken, parent, spawnDepth}` emits the five `CLAUDE_CODE_REMOTE_SESSION_ID`/`MA_MCP_URL`/`MA_MCP_WORKER_TOKEN`/`MA_PARENT_SESSION_ID`/`MA_MCP_SPAWN_DEPTH` vars; WITHOUT it, byte-identical to today (BP4/BP7). Assert the intercom-namespace footgun is fixed: OMIT `ccr-poc-test` for a bridge peer (Q4 — no namespace env when identity present, MINOR-10). `spawnArgsFor` with `mcpConfigPath` + `allowedTools` (a CSV STRING it's handed) appends `--mcp-config <path> --allowedTools <csv> --strict-mcp-config`; without → unchanged.
- **Impl:** extend `spawnEnvFor({..., identity?})` + `spawnArgsFor({..., mcpConfigPath?, allowedTools?})` in [`ccr-ingress/src/spawn.mjs`](../../ccr-ingress/src/spawn.mjs) — all additions guarded (absent → byte-identical). `spawnArgsFor` EMITS WHATEVER `allowedTools` CSV it's handed (the CSV is computed ma-api-side in Task 3.2, NOT hardcoded here — plan-review Q2: a bare `mcp__ma-peers__*` would strip the peer's own tools). Update `spawnWorker` (the ccr-ingress wrapper) to thread the new inputs.
- **Commit:** `feat(ccr-ingress): spawn contract carries S5 identity env + ma-peers mcp-config + handed allowlist (guarded)` — pathspec `ccr-ingress/src/spawn.mjs ccr-ingress/src/spawn.test.mjs`.

**Phase 1 gate:** `ccr-ingress` selfcheck green; bare path byte-unchanged. Task-reviewer sign-off.

---

## Phase 2 — rc-bridge handoff (work-item → /work/poll → orchestrator)

### Task 2.1 — `spawnFieldsFor` + `/work/poll` forward the identity payload
- **Test first:** `engine/work.test.mjs` — `spawnFieldsFor` given identity fields includes them in its output (UPDATE the existing byte-pin `toEqual` at [:13](../../rc-bridge/engine/work.test.mjs#L13) to the new field set — legitimate wire-contract, MINOR-9). `api/control-plane.test.mjs` — a `/work/poll` whose claimed work item carries `{workerToken, mcpUrl, parent, treeId, depth, cwd, mcpConfig}` returns them in `spawn` (not truncated — gap 4); a bare item (no identity) returns today's 4-field shape.
- **Impl:** extend `spawnFieldsFor` ([`engine/work.mjs:8`](../../rc-bridge/engine/work.mjs#L8)) to spread identity fields when present; read them off `work` in `/work/poll` ([`api/control-plane.mjs:54-63`](../../rc-bridge/api/control-plane.mjs#L54)) and pass into `spawnFieldsFor`. Keep the self-minted `sessionIngressToken` (orthogonal data-plane token).
- **Commit:** `feat(rc-bridge): /work/poll forwards the ma-peers identity payload (no truncation)` — pathspec `rc-bridge/engine/work.mjs rc-bridge/engine/work.test.mjs rc-bridge/api/control-plane.mjs rc-bridge/api/control-plane.test.mjs`.

### Task 2.2 — orchestrator `spawnWorker` threads identity + cwd + configDir + mcp-config (C2)
- **Test first:** `broker/orchestrator.test.mjs` (or a scenario) — `spawnWorker(spawnFields)` with identity threads it into `spawnEnvFor`/`spawnArgsFor` (assert the child env/argv via a spy or a dry-run builder), sets `cwd` AND `configDir` (→ `CLAUDE_CONFIG_DIR`), writes + later unlinks the `ma-peers` config scratch file (MINOR-8: assert cleanup on `child.on('exit')`); a bare `spawnFields` spawns byte-identically (BP7). Assert it DELEGATES to the shared builders, not a duplicated arg list (§4.4 / drift guard).
- **Impl:** widen `spawnWorker` in [`broker/orchestrator.mjs:31-41`](../../rc-bridge/broker/orchestrator.mjs#L31) to destructure + thread `{identity, mcpConfig, allowedTools, cwd, configDir}`; add `cwd` to the `spawn(CLAUDE, args, {...})` call (none today — [:37](../../rc-bridge/broker/orchestrator.mjs#L37)); write the config file (content-carried) + unlink on exit/ack. This is where **C2's cwd** lands. NOTE `configDir` is a work-item field (plan-review MAJOR: it's the ma-api-minted isolated dir path, same-host posture — it MUST be in the §4.3 payload + BP3 snapshot, not orchestrator-minted, else `ma:runtime.config_dir` would lie). Keep the two `spawnWorker` wrappers using the shared builders (do NOT duplicate; full merge blocked by bin-resolution/stdio divergence — shared builders + thin wrappers is the target).
- **Commit:** `feat(rc-bridge): orchestrator spawns bridge peer with identity env + mcp-config + project cwd + configDir (C2)` — pathspec `rc-bridge/broker/orchestrator.mjs rc-bridge/broker/orchestrator.test.mjs`.

**Phase 2 gate:** `rc-bridge` `bun test` + `scenarios/spawn-contract.mjs` + selfcheck green; the handoff round-trips a synthetic identity payload memory AND redis backend (redis via the ephemeral-redis harness). Task-reviewer sign-off.

---

## Phase 3 — ma-api dispatch + identity (the gate widen)

> **A-coordination gate (plan-review).** Peer A (skills) is actively editing `managed-agents-api/routes/server.ts` (`spawnCloudWorker` ~:552, `mintAgent` ~:708). B's Phase-3 edits are in `createSessionInternal` (~:797-951), the terminal sink (~:651), `spawn_peer` in `mcp/tools.ts`, and `bridge-driver/index.ts` — DIFFERENT regions/functions, but the SAME `routes/server.ts` file. Before starting Phase 3: check A's live status, `send` A the exact regions B will touch (createSessionInternal identity block + the bridge dispatch branch), confirm zero hunk-overlap (`expects_reply:true`), and if they collide, serialize or use the filtered-patch recipe (`avoiding-shared-worktree-conflicts` skill). Pathspec hygiene alone does NOT prevent same-file concurrent-hunk conflicts.

### Task 3.0 — the operator entry point: `backend` param on `spawn_peer` (§4.0)
- **Test first:** `test/mcp-spawn.e2e.test.ts` (or a new `bridge-peer.test.ts`) — `spawn_peer {backend:"bridge"}` on a backend WITH an injected engine mints a session whose environment `config.type === "bridge"` AND is callback-capable (token minted); `spawn_peer {backend:"bridge"}` with NO engine → a clear `[spawn_peer denied] bridge backend requires an injected rc-bridge engine` text (no session minted); the EXISTING ADV-5 test (`{config:{type:"bridge"}}` implicit → still cloud) STILL PASSES (the implicit pin is untouched); default `spawn_peer` (no `backend`) → cloud, unchanged.
- **Impl:** add a top-level `backend` param (`enum:["cloud","bridge"]`, default `"cloud"`) to `spawn_peer` ([mcp/tools.ts:229](../../managed-agents-api/mcp/tools.ts#L229)). When `backend==="bridge"`: gate on `ctx`-visible engine presence (thread an `engineAvailable` flag or a denial hook into the mcp-face ctx from `buildServer` where `opts.engine` is known); set the minted env `config.type = "bridge"` (a DELIBERATE channel — the ADV-5 `type:"cloud"` LAST-pin stays for the implicit `config.type` passthrough, so only the explicit `backend` opts in). Keep the `sopts.callbackCapable` + `callerIdentity` seam (same quota/ownership/depth accounting — Q6).
- **Commit:** `feat(ma-api): spawn_peer backend:'bridge' — deliberate opt-in for a bridge peer (ADV-5 implicit pin retained)` — pathspec `managed-agents-api/mcp/tools.ts managed-agents-api/routes/server.ts managed-agents-api/test/mcp-spawn.e2e.test.ts` (+ bridge-peer.test.ts).

### Task 3.1 — callback-capable bridge gate + `ma:runtime` + config-dir (id-keyed, allowlist)
- **Test first:** `test/bridge-peer.test.ts` — a bridge session created via `spawn_peer {backend:"bridge"}` (Task 3.0's real path) MINTS a worker token bound to its id/depth/tree (registry entry — BP1) + persists `ma:runtime {depth, parent, tree_id, cwd, mode:"allowlist", config_dir, claude_session_id:null}` (BP2, note `claude_session_id: claudeSessionId ?? null` so the key isn't dropped); the `config_dir` is keyed on the ma `id` (NOT `undefined` — plan-review: bridge has no claude sid at resolve time) and the dir EXISTS; a `/v1` bridge create mints NONE + keeps plain metadata; a callback-capable bridge in `inherit` → create-time error (§4.1a).
- **Impl:** in `createSessionInternal` (symbol-anchored), introduce `callbackCapableBridge = cfg.type === "bridge" && sopts?.callbackCapable === true`; re-scope the identity blocks (token mint, depth/parent/tree derivation, `ma:runtime` persistence) from `isCloud` to `isCloud || callbackCapableBridge` per §4.1's three-way split; keep the claude-sid mint + `claudeIdBySession` collision guard cloud-only. For the bridge branch: force `workerMode = "allowlist"` (error on `inherit`), and RELOCATE the `resolveWorkerConfigDir` call to AFTER `const id = ids("session")`, keying the dir on `id` (cloud keeps its pre-id, claude-sid-keyed resolution unchanged — plan-review MAJOR: `resolveWorkerConfigDir` currently keys on the undefined bridge claudeSessionId). Compute `ma:runtime.config_dir` from this id-keyed dir.
- **Commit:** `feat(ma-api): callback-capable bridge session mints identity + id-keyed allowlist config-dir` — pathspec `managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.2 — bridge dispatch puts the FULL identity payload on the work item
- **Test first:** `test/bridge-peer.test.ts` (+ `dispatch.test.ts` pattern) — a callback-capable bridge create enqueues `{id, sessionId, workerToken, mcpUrl, parent, treeId, depth, cwd, configDir, allowedTools, mcpConfig}` (a fake engine captures `enqueueWork`'s arg — BP3, the FULL field set incl. `configDir` + `allowedTools` per plan-review); `mcpConfig` is the `ma-peers` JSON with `${VAR}` placeholders (no literal token — §4.3/Q1); `allowedTools` is the MERGED CSV (agent built-ins + `mcp__ma-peers__*`, NOT bare — Q2); a non-callback bridge enqueues bare `{id, sessionId}` (BP7).
- **Impl:** widen `createBridgeDriver.start` ([bridge-driver/index.ts:34](../../managed-agents-api/bridge-driver/index.ts#L34)) + the Engine type to accept + enqueue the identity payload; build the `ma-peers` config via `buildMcpConfig(agentSnapshot.mcp_servers, true)` (JSON on the item); compute `allowedTools` CSV = `resolveToolFlags(agentSnapshot.tools).allowedTools` + `mcp__acp-custom__*` + `mcp__ma-peers__*` (mirror [server.ts:590-596](../../managed-agents-api/routes/server.ts#L590)); pass `mcpUrl = mcpBaseUrl`, `workerToken` (minted 3.1), `cwd = cfg.cwd`, `configDir` (the id-keyed dir from 3.1).
- **Commit:** `feat(ma-api): bridge dispatch threads the full ma-peers identity payload (configDir + merged allowlist)` — pathspec `managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.3 — claude_session_id reconciliation via handleWorkerEvent
- **Test first:** `test/bridge-peer.test.ts` — feeding `handleWorkerEvent` a batch with a `{type:"system",subtype:"init",session_id:"abc"}` payload writes `abc` into the session's `ma:runtime.claude_session_id` (BP9); idempotent (a second/different init doesn't overwrite); a session whose worker never emits init keeps `null`.
- **Impl:** `handleWorkerEvent(parsed)` takes NO sessionId, but the driver is instantiated PER-SESSION at the `driver.start` call site with `id` in closure — so wire an `onInit(claudeSid)` callback INTO `createBridgeDriver` AT THAT CALL SITE (closing over `id`), NOT in buildServer generically (plan-review precision fix). Alternatively do the reconciliation in `ingestWorkerEvent(sessionId, parsed)` which already has the sid. In `handleWorkerEvent`, before/alongside `claudeToMa`, detect `payload.type==="system" && payload.subtype==="init"` → call it with `payload.session_id`. Update `ma:runtime` via the existing mutate pattern (reuse how `markAwake`/`markLive` write `ma:runtime`; a `readRuntime`-then-write helper — first-non-null wins).
- **Commit:** `feat(ma-api): reconcile bridge worker's claude session-id from system/init into ma:runtime` — pathspec `managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.4 — VERIFY terminal token revocation + assert reclaim-freshness invariant
- **Test first:** `test/bridge-peer.test.ts` — a bridge terminal event (`session.status_terminated` via the shared `sinkFor`) fires `onSessionTerminal` → the worker token is revoked (BP8 terminal arm). Concretely (plan-review: make the negative test non-vacuous): SPY on `mcpFace.workerTokens.mint`; drive `resolveCaller` across a SIMULATED reclaim (same token re-presented) and assert (a) mint call-count UNCHANGED (no re-mint on the rc-bridge reclaim path — BLOCKER-1 guard), (b) common case still resolves `worker`, (c) after clearing the `workerTokens` registry (simulating an ma-api restart), the same token resolves `operator` OBSERVABLY via `observeToolCalls` (not a fake continued identity).
- **Impl:** VERIFY (do NOT re-wire) — the shared `sinkFor` terminal branch ALREADY calls `mcpFace.onSessionTerminal(id)` for ALL kinds incl. bridge ([server.ts:651](../../managed-agents-api/routes/server.ts#L651)), and `onSessionTerminal` already revokes ([mcp/server.ts:334](../../managed-agents-api/mcp/server.ts#L334)); bridge's `makeSink` is that shared sink with `kind:"bridge"`. So BP8's terminal-revocation works the moment Task 3.1 mints the token — NO new wiring, just add the assertion (plan-review: the earlier "wire the bridge terminal path" was inaccurate — it already exists). No re-mint code exists to add — the test asserts its ABSENCE.
- **Commit:** `test(ma-api): assert bridge peer token revoked on terminal + no reclaim re-mint (honest freshness)` — pathspec `managed-agents-api/test/bridge-peer.test.ts` (+ any tiny assertion-enabling export in `routes/server.ts` if needed).

**Phase 3 gate:** `managed-agents-api` `bun test` green; BP1/BP2/BP3/BP7/BP8/BP9 pass at `$0`. Task-reviewer sign-off.

---

## Phase 4 — billed live E2E (BP5 + BP6)

### Task 4.1 — BP5 + BP10: bridge worker calls back with unforgeable identity + its OWN tools work
- **Test first** (`test/bridge-peer-callback.live.test.ts`, `CCM_LIVE`/`RC_E2E_BILL` gated, mirrors `s5-callback-xagent.live.test.ts` + the spike composition): drive a REAL bridge peer end-to-end through the full ma-api→rc-bridge→ccr-ingress stack via `spawn_peer {backend:"bridge"}` (Task 3.0's real path — NOT the hand-injected spike config), instruct it to (a) call `mcp__ma-peers__spawn_peer`/`list_sessions` AND (b) use a NON-ma-peers built-in (e.g. a trivial `Bash echo`/`Read` in its cwd — BP10). ORACLES: `observeToolCalls` captures `caller.kind==="worker"` with the worker's sessionId (NOT operator — the load-bearing token→worker proof, BP5), OR an engine-side sub-peer store row under the worker's parent/tree; AND the turn COMPLETES with the built-in's result (BP10 — a bare-`ma-peers` allowlist would hang on the built-in). Terminate the tree in `finally`.
- **Impl:** none beyond wiring already built (this test EXERCISES Phases 1-3); add composition glue the real path needs (the broker-role inline claim+spawn, like `bridge-turn-e2e.mjs`, WITH auto-approve OFF — the allowlist must be what lets tools through, proving BP10).
- **Commit:** `test(ma-api): billed BP5+BP10 — real bridge peer calls back (worker identity) + its own tools work (not a subset)` — pathspec the new test (+ any scenario helper).

### Task 4.2 — BP6: bridge worker joins the intercom mesh + reachable
- **Test first** (`test/bridge-peer-mesh.live.test.ts`, gated, mirrors `s5-meshjoin.live.test.ts` + ephemeral redis): a REAL bridge peer registers in the mesh (redis oracle: self/beat/alias under claude's sid; the sid CROSS-CHECKS `ma:runtime.claude_session_id` populated via Task 3.3's reconciliation — the two-system agreement) and is reachable by an independent `send` landing in its inbox.
- **Impl:** none beyond wiring; composition glue as needed.
- **Commit:** `test(ma-api): billed BP6 — real bridge peer joins intercom mesh + reachable by name` — pathspec the new test.

**Phase 4 gate:** both billed tests PASS with real claude (auto-approve OFF — the allowlist carries tool permission); BP5/BP6/BP10 proven; the cross-agent redis oracle confirms un-fakeable identity + mesh. Task-reviewer sign-off.

---

## Closeout (after all phases green)

1. **Whole-branch adversarial review** (merged state, ALL three components): cross-cutting sweep — grep every identity-field surface across ma-api/rc-bridge/ccr-ingress (the payload field names must agree end-to-end), both `spawnWorker`s stay in sync, integration seams, commit-claims-vs-code, bare-bridge byte-invariance, the `intercom-sweep` skill. Two-sided closure with the reviewer.
2. **ADR-041** (`docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md`): the bridge-worker-as-peer decision + the cross-component handoff + the allowlist-mode pin + the honest token-freshness/restart posture (Q5 follow-up) + the secret-in-redis stance.
3. **Living docs:** flip the spec to fully Accepted-implemented; update [`rc-bridge/README.md:63`](../../rc-bridge/README.md) (the "does NOT register as a neighbors peer" note → "bridge workers CAN now be peers when spawned callback-capable via ma-api"); update `managed-agents-api/README.md`; the S0 index + the handover roadmap ([`2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) §8 "B" row → done, "C2" → subsumed/done).

## Risks / open (carried from spec §7/§8)
- **A-coordination on `routes/server.ts`** — the Phase-3 gate above; coordinate regions with peer A before editing, filtered-patch if collision.
- **Double `spawnWorker` drift** — shared builders + thin wrappers (full merge blocked by bin/stdio divergence); BP4 asserts both. **Secret-in-redis** (§7 alert) — ADR records the stance; Q5 (post-restart reconciliation) named-deferred. **Namespace** (Q4) — OMIT the env, repo-anchor default; BP6 verifies. **Empty-dir mesh** (Q3) — BP6 is the honest re-proof; seed intercom config if the empty dir can't join. **Entry-point security** (Q6) — the `backend:"bridge"` opt-in inherits cloud's accounting; ADV-5 implicit pin retained. **Cross-component field-name agreement** — the bottom-up order + `$0` snapshots at each seam are the guard.
