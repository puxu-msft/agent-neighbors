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
- **Test first** (`ccr-ingress/src/spawn.test.mjs` or the selfcheck): `spawnEnvFor` with an `identity` payload `{remoteSessionId, mcpUrl, workerToken, parent, spawnDepth}` emits the five `CLAUDE_CODE_REMOTE_SESSION_ID`/`MA_MCP_URL`/`MA_MCP_WORKER_TOKEN`/`MA_PARENT_SESSION_ID`/`MA_MCP_SPAWN_DEPTH` vars; WITHOUT it, byte-identical to today (BP4/BP7). Assert the intercom-namespace footgun is fixed: no unconditional `ccr-poc-test` when a bridge-peer namespace is threaded / omitted (MINOR-10). `spawnArgsFor` with `mcpConfigPath` + `allowMaPeers:true` appends `--mcp-config <path> --allowedTools mcp__ma-peers__* --strict-mcp-config`; without → unchanged.
- **Impl:** extend `spawnEnvFor({..., identity?})` + `spawnArgsFor({..., mcpConfigPath?, allowMaPeers?})` in [`ccr-ingress/src/spawn.mjs`](../../ccr-ingress/src/spawn.mjs) — all additions guarded (absent → byte-identical). Update `spawnWorker` (the ccr-ingress wrapper) to thread the new inputs.
- **Commit:** `feat(ccr-ingress): spawn contract carries S5 identity env + ma-peers mcp-config/allowlist (guarded)` — pathspec `ccr-ingress/src/spawn.mjs ccr-ingress/src/spawn.test.mjs`.

**Phase 1 gate:** `ccr-ingress` selfcheck green; bare path byte-unchanged. Task-reviewer sign-off.

---

## Phase 2 — rc-bridge handoff (work-item → /work/poll → orchestrator)

### Task 2.1 — `spawnFieldsFor` + `/work/poll` forward the identity payload
- **Test first:** `engine/work.test.mjs` — `spawnFieldsFor` given identity fields includes them in its output (UPDATE the existing byte-pin `toEqual` at [:13](../../rc-bridge/engine/work.test.mjs#L13) to the new field set — legitimate wire-contract, MINOR-9). `api/control-plane.test.mjs` — a `/work/poll` whose claimed work item carries `{workerToken, mcpUrl, parent, treeId, depth, cwd, mcpConfig}` returns them in `spawn` (not truncated — gap 4); a bare item (no identity) returns today's 4-field shape.
- **Impl:** extend `spawnFieldsFor` ([`engine/work.mjs:8`](../../rc-bridge/engine/work.mjs#L8)) to spread identity fields when present; read them off `work` in `/work/poll` ([`api/control-plane.mjs:54-63`](../../rc-bridge/api/control-plane.mjs#L54)) and pass into `spawnFieldsFor`. Keep the self-minted `sessionIngressToken` (orthogonal data-plane token).
- **Commit:** `feat(rc-bridge): /work/poll forwards the ma-peers identity payload (no truncation)` — pathspec `rc-bridge/engine/work.mjs rc-bridge/engine/work.test.mjs rc-bridge/api/control-plane.mjs rc-bridge/api/control-plane.test.mjs`.

### Task 2.2 — orchestrator `spawnWorker` threads identity + cwd + mcp-config (C2)
- **Test first:** `broker/orchestrator.test.mjs` (or a scenario) — `spawnWorker(spawnFields)` with identity threads it into `spawnEnvFor`/`spawnArgsFor` (assert the child env/argv via a spy or a dry-run builder), writes + later unlinks the `ma-peers` config scratch file (MINOR-8: assert cleanup on `child.on('exit')`); a bare `spawnFields` spawns byte-identically (BP7). Assert it DELEGATES to the shared builders, not a duplicated arg list (§4.4 / drift guard).
- **Impl:** widen `spawnWorker` in [`broker/orchestrator.mjs:31-41`](../../rc-bridge/broker/orchestrator.mjs#L31) to destructure + thread `{identity, mcpConfig, cwd, configDir}`; write the config file (if content-carried) + unlink on exit/ack. This is where **C2's cwd** lands. Keep the two `spawnWorker` wrappers in sync (or extract a shared helper — prefer unifying per §7).
- **Commit:** `feat(rc-bridge): orchestrator spawns bridge peer with identity env + mcp-config + project cwd (C2)` — pathspec `rc-bridge/broker/orchestrator.mjs rc-bridge/broker/orchestrator.test.mjs`.

**Phase 2 gate:** `rc-bridge` `bun test` + `scenarios/spawn-contract.mjs` + selfcheck green; the handoff round-trips a synthetic identity payload memory AND redis backend (redis via the ephemeral-redis harness). Task-reviewer sign-off.

---

## Phase 3 — ma-api dispatch + identity (the gate widen)

### Task 3.1 — callback-capable bridge gate + `ma:runtime` + config-mode (allowlist)
- **Test first:** `test/bridge-peer.test.ts` — a bridge session created callback-capable (via the `createSession` engine with `sopts.callbackCapable:true`, mirroring `s5-callback-injection.test.ts`) MINTS a worker token bound to its id/depth/tree (registry has the entry — BP1) + persists `ma:runtime {depth, parent, tree_id, cwd, mode:"allowlist", config_dir, claude_session_id:null}` (BP2); a `/v1` bridge create mints NONE + keeps plain metadata; a callback-capable bridge in `inherit` mode → create-time error (§4.1a). `resolveWorkerConfigDir` is invoked for the bridge peer (a dir is minted).
- **Impl:** in `createSessionInternal` ([routes/server.ts](../../managed-agents-api/routes/server.ts), symbol-anchored), introduce `callbackCapableBridge = cfg.type === "bridge" && sopts?.callbackCapable === true`; re-scope the identity blocks (mint, depth/parent/tree derivation, `ma:runtime` persistence, config-dir resolution) from `isCloud` to `isCloud || callbackCapableBridge` per §4.1's three-way split; keep the claude-sid mint + `claudeIdBySession` collision guard cloud-only. Pin the bridge peer's mode to `allowlist` (error on `inherit`).
- **Commit:** `feat(ma-api): callback-capable bridge session mints identity + allowlist config-dir` — pathspec `managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.2 — bridge dispatch puts the identity payload on the work item
- **Test first:** `test/bridge-peer.test.ts` (+ `dispatch.test.ts` pattern) — a callback-capable bridge create enqueues `{id, sessionId, workerToken, mcpUrl, parent, treeId, depth, cwd, mcpConfig}` (a fake engine captures `enqueueWork`'s arg — BP3); the `mcpConfig` is the `ma-peers` JSON with `${VAR}` placeholders (no literal token in the file — §4.3/Q1); a non-callback bridge enqueues bare `{id, sessionId}` (BP7).
- **Impl:** widen `createBridgeDriver.start` ([bridge-driver/index.ts:34](../../managed-agents-api/bridge-driver/index.ts#L34)) + the Engine type to accept + enqueue the identity payload; build the `ma-peers` config via `buildMcpConfig(agentSnapshot.mcp_servers, /*callbackCapable*/true)` and put its JSON on the item; ma-api passes `mcpUrl = mcpBaseUrl`, `workerToken` (minted 3.1), `cwd = cfg.cwd`.
- **Commit:** `feat(ma-api): bridge dispatch threads the ma-peers identity payload onto the work item` — pathspec `managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.3 — claude_session_id reconciliation via handleWorkerEvent
- **Test first:** `test/bridge-peer.test.ts` — feeding `handleWorkerEvent` a batch with a `{type:"system",subtype:"init",session_id:"abc"}` payload writes `abc` into the session's `ma:runtime.claude_session_id` (BP9); idempotent (a second/different init doesn't overwrite); a session whose worker never emits init keeps `null`.
- **Impl:** add a store-update callback to `createBridgeDriver` opts; in `handleWorkerEvent`, before/alongside `claudeToMa`, detect `payload.type==="system" && payload.subtype==="init"` and call it with `payload.session_id`. Wire the callback in `buildServer` to update `ma:runtime` (reuse the runtime read/write helpers; first-non-null wins).
- **Commit:** `feat(ma-api): reconcile bridge worker's claude session-id from system/init into ma:runtime` — pathspec `managed-agents-api/bridge-driver/index.ts managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

### Task 3.4 — terminal token revocation + reclaim-freshness invariant
- **Test first:** `test/bridge-peer.test.ts` — a bridge terminal event (`session.status_terminated` via `handleWorkerEvent`) fires `onSessionTerminal` → the worker token is revoked (BP8 terminal arm); a token NOT terminal-revoked still resolves after a simulated reclaim (common-case invariant); assert NO code path re-mints on a rc-bridge reclaim (BLOCKER-1 regression guard — there is no such call). Document (test comment) the ma-api-restart `operator`-downgrade as observable, not faked.
- **Impl:** wire the bridge terminal path (the sink that sees `status_terminated`) to `mcpFace.onSessionTerminal(id)` (cloud does this at the terminal branch; bridge must too). No re-mint code — assert its absence.
- **Commit:** `feat(ma-api): revoke bridge peer token on terminal; assert no reclaim re-mint (honest freshness)` — pathspec `managed-agents-api/routes/server.ts managed-agents-api/test/bridge-peer.test.ts`.

**Phase 3 gate:** `managed-agents-api` `bun test` green; BP1/BP2/BP3/BP7/BP8/BP9 pass at `$0`. Task-reviewer sign-off.

---

## Phase 4 — billed live E2E (BP5 + BP6)

### Task 4.1 — BP5: bridge worker calls back with unforgeable WORKER identity
- **Test first** (`test/bridge-peer-callback.live.test.ts`, `CCM_LIVE`/`RC_E2E_BILL` gated, mirrors `s5-callback-xagent.live.test.ts` + the spike composition): drive a REAL bridge peer end-to-end through the full ma-api→rc-bridge→ccr-ingress stack (reuse the spike's composition, now with the REAL wiring instead of the hand-injected config), instruct it to call `mcp__ma-peers__spawn_peer`/`list_sessions`; ORACLE: `observeToolCalls` captures `caller.kind==="worker"` with the worker's sessionId (NOT operator — the load-bearing token→worker proof), OR an engine-side sub-peer store row under the worker's parent/tree. Terminate the tree in `finally`.
- **Impl:** none beyond wiring already built (this test EXERCISES Phases 1-3); add any composition glue the real path needs (the broker-role inline claim+spawn, like `bridge-turn-e2e.mjs`).
- **Commit:** `test(ma-api): billed BP5 — real bridge peer calls back with unforgeable worker identity` — pathspec the new test (+ any scenario helper).

### Task 4.2 — BP6: bridge worker joins the intercom mesh + reachable
- **Test first** (`test/bridge-peer-mesh.live.test.ts`, gated, mirrors `s5-meshjoin.live.test.ts` + ephemeral redis): a REAL bridge peer registers in the mesh (redis oracle: self/beat/alias under claude's sid; the sid CROSS-CHECKS `ma:runtime.claude_session_id` populated via Task 3.3's reconciliation — the two-system agreement) and is reachable by an independent `send` landing in its inbox.
- **Impl:** none beyond wiring; composition glue as needed.
- **Commit:** `test(ma-api): billed BP6 — real bridge peer joins intercom mesh + reachable by name` — pathspec the new test.

**Phase 4 gate:** both billed tests PASS with real claude; the cross-agent redis oracle confirms un-fakeable identity + mesh. Task-reviewer sign-off.

---

## Closeout (after all phases green)

1. **Whole-branch adversarial review** (merged state, ALL three components): cross-cutting sweep — grep every identity-field surface across ma-api/rc-bridge/ccr-ingress (the payload field names must agree end-to-end), both `spawnWorker`s stay in sync, integration seams, commit-claims-vs-code, bare-bridge byte-invariance, the `intercom-sweep` skill. Two-sided closure with the reviewer.
2. **ADR-041** (`docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md`): the bridge-worker-as-peer decision + the cross-component handoff + the allowlist-mode pin + the honest token-freshness/restart posture (Q5 follow-up) + the secret-in-redis stance.
3. **Living docs:** flip the spec to fully Accepted-implemented; update [`rc-bridge/README.md:63`](../../rc-bridge/README.md) (the "does NOT register as a neighbors peer" note → "bridge workers CAN now be peers when spawned callback-capable via ma-api"); update `managed-agents-api/README.md`; the S0 index + the handover roadmap ([`2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) §8 "B" row → done, "C2" → subsumed/done).

## Risks / open (carried from spec §7/§8)
- **Double `spawnWorker` drift** — Phase 2 prefers unifying the wrappers; BP4 asserts both. **Secret-in-redis** (§7 alert) — ADR records the stance; Q5 (post-restart reconciliation) named-deferred. **Namespace threading** (Q4) — pinned in Task 1.1/3.2. **Cross-component field-name agreement** — the bottom-up order + the `$0` snapshots at each seam are the guard.
