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

## Re-review closure (2026-07-08)
Returned to the SAME reviewer with the revised spec + plan. Outcome recorded below.
