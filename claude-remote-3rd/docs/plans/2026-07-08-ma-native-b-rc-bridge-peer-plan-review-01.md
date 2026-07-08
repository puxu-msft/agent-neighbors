# Plan B — adversarial review 01 + resolution
# 计划 B —— 对抗性复审 01 + 处置

**Date:** 2026-07-08 · **Reviewer:** independent adversarial subagent (ecc:planner, guided by the project axis) · **Subject:** [`2026-07-08-ma-native-b-rc-bridge-peer-plan.md`](2026-07-08-ma-native-b-rc-bridge-peer-plan.md) · **Verdict at review:** "NOT executable as written — 1 BLOCKER + 4 MAJORs + 2 accuracy fixes." · **Resolution:** all adopted; spec + plan revised; the entry-point BLOCKER escalated to a user decision (chose the `spawn_peer backend` param). Re-review closure recorded at the bottom.

Per `record-not-adopted`: every finding + disposition. All ADOPTED (the review was correct — I verified the entry-point BLOCKER + the config-dir-key MAJOR against code before accepting).

## BLOCKER — no production entry point for a callback-capable bridge peer
`spawn_peer` PINS `type:"cloud"` LAST ([mcp/tools.ts:282](../../managed-agents-api/mcp/tools.ts#L282), ADV-5), so a caller's `config.type:"bridge"` is ignored; `/v1` omits `sopts.callbackCapable`. So `callbackCapableBridge` would be production-dead — tests could drive `createSession` directly but no operator could. Verified against the ADV-5 test ([test/mcp-spawn.e2e.test.ts:89](../../managed-agents-api/test/mcp-spawn.e2e.test.ts#L89)). → **ADOPTED + USER-DECIDED.** ADV-5 protected against an IMPLICIT `config.type` flip to a bridge env needing an engine — a fail-safe, not a ban. User chose: add an EXPLICIT top-level `backend` param to `spawn_peer` (`enum:["cloud","bridge"]`, default cloud). §4.0 (spec) + Task 3.0 (plan) added; the implicit ADV-5 pin + its test STAY (the accidental path is still guarded); `backend:"bridge"` gated on the engine present. BP1 now tests the real `spawn_peer {backend:"bridge"}` path, not the raw fn.

## MAJORs

**M1 — Q2 allowlist merge (bare `mcp__ma-peers__*` = subset peer).** Cloud merges the agent's enabled built-ins + acp-custom INTO `--allowedTools` alongside `mcp__ma-peers__*` ([server.ts:590-596](../../managed-agents-api/routes/server.ts#L590)); a bare `mcp__ma-peers__*` under `--strict-mcp-config` makes the peer HANG on its own Bash/Edit. No BP exercised a non-ma-peers tool → would ship green. → **ADOPTED.** §4.3 computes the FULL merged CSV ma-api-side + threads it on the item; `spawnArgsFor` emits what it's handed (Task 1.1); new **BP10** (billed, folds into BP5) drives a non-ma-peers built-in to prove non-subset.

**M2 — `configDir` has no payload carrier.** Task 2.2 threaded `configDir` into `spawnEnvFor` but the §4.3/BP3 field set omitted it → orchestrator can't receive it, or mints its own → `ma:runtime.config_dir` lies. → **ADOPTED.** `configDir` added to the canonical payload + BP3 snapshot (§4.3, Task 2.2/3.2); same-host posture (§6).

**M3 — config-dir key `undefined` + resolution ordering.** `resolveWorkerConfigDir` keys on `claudeSessionId` ([server.ts:514-519](../../managed-agents-api/routes/server.ts#L514)), undefined for bridge → all bridge peers collide on `.../undefined`; and it's called before `const id = ids("session")`. → **ADOPTED.** §4.1a + Task 3.1: key the bridge dir on the ma `id`, RELOCATE the resolution after id-mint for the bridge branch (cloud unchanged).

**M4 — Q3 mesh contents (empty dir ≠ spike's curated dir).** `resolveWorkerConfigDir` mkdirs an EMPTY dir; the spike joined the mesh with a CURATED config dir. The empty-dir mesh path is unproven. → **ADOPTED.** §4.1a: the contract is empty dir + worker cwd = project + repo-anchor namespace (matching S5 cloud P5); BP6 is the honest re-proof of the empty-dir path; if it can't join, B seeds the minimal intercom config (documented, not silent). Q3 records the open sub-decision.

## Accuracy fixes
**A1 — Task 3.4 impl redundant.** The shared `sinkFor` terminal branch ALREADY calls `onSessionTerminal` for bridge ([server.ts:651](../../managed-agents-api/routes/server.ts#L651)) → revoke already wired. → **ADOPTED.** Task 3.4 reframed to VERIFY + assert (no new wiring); the negative "no re-mint" test made concrete (spy on `mint`, assert call-count unchanged + observable `operator` downgrade after registry-clear).

**A2 — Task 3.3 callback wiring point.** `handleWorkerEvent(parsed)` has no sessionId; the per-session driver closes over `id` at the `driver.start` call site. → **ADOPTED.** Task 3.3: wire `onInit` at the call site closing over `id` (or reconcile in `ingestWorkerEvent(sid, parsed)`).

## Other adopted
- **Q4 namespace** — the review noted "pinned" was actually "restating options." → DECIDED: OMIT the namespace env (repo-anchor default), BP6 verifies (§4.4/Q4).
- **A-coordination** — Tasks 3.x share `routes/server.ts` with peer A (skills). → Added an explicit Phase-3 coordination gate (send A the regions, confirm zero overlap, filtered-patch if collision).
- **BP coverage** — the review confirmed every BP1-BP9 mapped, no scope creep; BP10 added for the subset gap.

## Re-review closure (2026-07-08) — round 2 findings + resolution
Returned to the SAME reviewer with the revised spec + plan. It confirmed the BLOCKER + M3/M4/A1/A2/Q4 AGREED-RESOLVED, but found **two must-fix items** the revisions left/introduced — both correct, both adopted:

- **M1 residual (subset peer) — the sharpest finding.** Forcing the bridge peer into `allowlist` mode + an auto-minted `tools:[]` agent → a BARE `mcp__ma-peers__*` allowlist → the peer's OWN Bash/Read HANG (subset, violates §1); `resolveToolFlags` only collects explicitly-enabled tools, so merging doesn't recover claude's default set. → **ADOPTED + SETTLED BY A THIRD BILLED PROBE.** Ran `SPIKE_BYPASS` (~$0.22): `--permission-mode bypassPermissions` (NO allowlist, NO auto-approve) made the worker run BOTH a built-in `Bash` (result surfaced) AND `mcp__ma-peers__list_sessions` — non-subset AND callback-capable, in one flag. This is spawn_peer's cloud DEFAULT ([tools.ts:280](../../managed-agents-api/mcp/tools.ts#L280)). **The whole `allowlist`-mode pin + `--allowedTools` CSV machinery is REVERSED**: bridge peer now uses `isolated` mode (mesh dir) + `bypassPermissions` (gate). Simpler + more correct. Spec §4.1a/§4.3/§4.4/BP4/BP10/Q2/Q3 + plan Tasks 1.1/2.1/2.2/3.0-3.1/3.2 all revised; the `allowedTools` field DROPPED, `permissionMode` field added.
- **M2 field-set inconsistency (must-fix).** BP3 + Task 2.1 omitted `configDir` (+ `allowedTools`) while §4.3/Task 2.2 required them → the Phase-2→3 seam breaks, BP4 unsatisfiable. → **ADOPTED.** Reconciled the FULL canonical set `{workerToken, mcpUrl, parent, treeId, depth, cwd, configDir, permissionMode, mcpConfig}` at EVERY seam (BP3, Task 2.1, Task 2.2, Task 3.2).
- **3.0/3.1 ordering (should-fix).** 3.0's "token minted" assertion depends on 3.1's gate re-scope → red at 3.0's commit. → **ADOPTED.** Merged Task 3.0+3.1 (ship together, split into two pathspec commits sharing one green suite).
- Plus adopted: pre-existing config-dir leak note (ADR should name it — bridge peer never hibernates so its id-keyed isolated dir is never swept, same posture cloud has for never-hibernated sessions), Task 3.3 `markHibernated`/`markAwake` (not `markLive`) precision.

All resolved via a third billed probe + targeted revisions. Second closure re-review recorded below.

## Second closure re-review (2026-07-08) — ARCHITECTURE CLEAN, sweep gap → swept → AGREED-RESOLVED
Round 3: the reviewer confirmed the `isolated`+`bypassPermissions` architecture is **clean + code-verified** (all four sub-questions checked: bypass branch genuinely runs no auto-approve; bypass is spawn_peer's cloud default at tools.ts:275/284; `isolated` gives the config-dir without allowlist flags per types.ts:45-49; genuinely more correct/non-subset), M2 field-set + 3.0/3.1 merge AGREED-RESOLVED — BUT flagged ONE NEW-ISSUE: the allowlist→bypass reversal wasn't swept to ALL surfaces (6 residual allowlist-era statements: spec §4.4 recipe / §6 / §7 / §4.3-intro / §4.5; plan "Settled facts" line 10-11 / Phase-4 gate / ADR line). → **ADOPTED + SWEPT (commit ac4e9da).** All 6 + the whole-doc grep swept to bypass; a final re-review (round 3.5) confirmed grep-level completeness: every remaining `allowlist` hit is either historical-reversal-narration or explicit-negation, NONE asserts the allowlist as the current mechanism; the 9-field canonical payload is byte-identical at all 5 sites. Plus two OPTIONAL polish items applied (spike-note reversal pointer; `permission_mode` added to §4.2's `ma:runtime` tuple to align with plan Task 3.1).

**FINAL: the plan is executable — proceed to implementation, no round-4.**
