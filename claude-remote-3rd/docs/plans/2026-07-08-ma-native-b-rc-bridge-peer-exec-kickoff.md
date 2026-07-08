# Kickoff — EXECUTE plan B: rc-bridge worker as a first-class peer
# 开工(执行)—— 计划 B:rc-bridge worker 成为一等 peer

> **START HERE (2026-07-08 handover): Phase 1 + Phase 2 are DONE, verified, and on `main`. Begin at PHASE 3.** See the plan's "Implementation progress" section. Landed: Task 1.1 `802dfa5` (ccr-ingress shared builders, reviewed CLOSED), Task 2.1 `51e0a02` + Task 2.2 `468b24b` (rc-bridge handoff + orchestrator, selfcheck 19/19 + spawn-contract 6/6 clean). **Phase 2's formal task-review is deferred to the whole-branch closeout review.** Remaining: **Phase 3 (ma-api dispatch)** → Phase 4 (billed BP5/BP6/BP10) → closeout.
>
> **Phase 3 GATE — coordinate with the active ma-api peer FIRST.** A peer is actively committing to `managed-agents-api/routes/server.ts` (skills/pagination/session.error, last touch ~2026-07-08 mid-session). ALL 4 Phase-3 tasks edit `createSessionInternal` in that file. Before starting: use the intercom `list`/`send` tools to check the peer's status, announce the exact regions B will touch (`createSessionInternal` identity block + the bridge dispatch branch + `mcp/tools.ts` `spawn_peer`), confirm zero hunk-overlap (`expects_reply:true`), and use the `avoiding-shared-worktree-conflicts` filtered-patch recipe if they collide. Do NOT clobber the peer's in-flight work.
>
> **rc-bridge selfcheck footgun:** `test-selfcheck.mjs` + scenarios spawn `api/bin.mjs` on FIXED ports 8799/8801 that can OUTLIVE the harness and strand the port → phantom Tier-3 failures on the next run. Before trusting a verdict: `ss -tlnp | grep -E '8799|8801'`, kill any leaked `api/bin.mjs`, re-run. Kill any server your own runs leak.

Copy into a fresh session to EXECUTE the (spike+spec+plan reviewed, two-sided closure reached) rc-bridge-worker-as-peer module, subagent-driven. The spike (3 billed probes) + spec + plan are DONE and on `main`.

## Read first
- **Plan (the how):** [`2026-07-08-ma-native-b-rc-bridge-peer-plan.md`](2026-07-08-ma-native-b-rc-bridge-peer-plan.md) — 4 phases (bottom-up: ccr-ingress → rc-bridge → ma-api → billed live), each task a TDD test + a pathspec commit, mapped to BP1–BP10. Follow it task-by-task.
- **Spec (the what/why):** [`../specs/2026-07-08-ma-native-b-rc-bridge-peer.md`](../specs/2026-07-08-ma-native-b-rc-bridge-peer.md) (BP1–BP10 acceptance).
- **Spike (settled facts, don't re-derive):** [`../../exp/2026-07-08-ma-bridge-peer/FINDINGS.md`](../../exp/2026-07-08-ma-bridge-peer/FINDINGS.md) — 3 billed probes (U1 reach + U3 mesh; allowlist; **bypass = the final permission recipe**).

## Load-bearing facts (from the reviewed plan — do NOT re-litigate)
- **Entry point:** a NEW `spawn_peer {backend:"bridge"}` param (default cloud), engine-gated. The ADV-5 implicit-`config.type` pin + its test STAY (only the explicit param opts in).
- **Permission:** the bridge peer runs `isolated` config-mode + `--permission-mode bypassPermissions` (spawn_peer's cloud default) — NOT an allowlist. Bypass (billed-proven) makes BOTH the peer's own built-ins AND `mcp__ma-peers__*` callable, no gate, no enumeration → non-subset. NO `--allowedTools`/`--strict-mcp-config`.
- **Two more injection points** beyond ma-api: `/work/poll` (`spawnFieldsFor`) + the orchestrator's OWN `spawnWorker` both currently TRUNCATE — widen both. `spawnArgsFor`/`spawnEnvFor` are the SHARED source of truth; the two `spawnWorker` wrappers only thread inputs (don't duplicate arg-building).
- **Canonical work-item payload:** `{id, sessionId, workerToken, mcpUrl, parent, treeId, depth, cwd, configDir, permissionMode, mcpConfig}` — identical at every seam (BP3/BP4).
- **config-dir** keyed on the ma `id` (bridge has no claude sid at resolve time), resolved AFTER id-mint for the bridge branch; cloud unchanged.
- **claude-sid reconciliation:** `handleWorkerEvent`/`ingestWorkerEvent` extracts the `system/init` `session_id` → `ma:runtime.claude_session_id` (BP6 cross-check).
- **Token freshness:** bridge reclaim is rc-bridge-internal, never re-mints (BLOCKER-1); in-memory token survives reclaim while ma-api lives; ma-api-restart → observable `operator` downgrade (Q5 named follow-up). Terminal revoke is ALREADY wired via the shared `sinkFor` — verify, don't re-wire.

## Disciplines (non-negotiable — same as S1–S5)
- **subagent-driven:** fresh implementer per task (TDD: failing test first) + a task reviewer per task + a final whole-branch adversarial review at closeout. Guide subagents with the axis: long-term-correctness over ROI, never-minimal, permissive-default (bypass, not restrict), honest-scope-not-fake, Role-4 (identity in `ma:runtime` + env/argv, NEVER SessionObj fields; `SessionStatus` unchanged), independent oracles (never self-consistent).
- **Test the lower member first:** ccr-ingress → rc-bridge → ma-api → live. Each member's suite green before commit (`bun test` in `managed-agents-api/`; `bun test && bun scenarios/spawn-contract.mjs && bun test-selfcheck.mjs` in `rc-bridge/`; `bun test-selfcheck.mjs` in `ccr-ingress/`).
- **Shared-worktree git: pathspec-only** (`git add -- <paths>`, `-m` before `--`), never `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit's staged set. **A-coordination:** Phase 3 touches `managed-agents-api/routes/server.ts`, which peer A (skills) also edits — before Phase 3, coordinate the region (send A, confirm zero overlap, `expects_reply:true`, filtered-patch if collision).
- **Billed probes pre-approved** (2026-07-08 directive) for BP5/BP6/BP10 (`CCM_LIVE`/`RC_E2E_BILL`); reuse the spike composition + the ephemeral-redis + cross-agent oracle from `test/s5-meshjoin.live.test.ts` / `s5-callback-xagent.live.test.ts`.
- **Two-sided closure:** return to the SAME reviewer to confirm AGREED-RESOLVED; never self-certify.
- **Output in Chinese; no hard-wrapping prose. git-guard footgun: create docs with the Write tool.**

## On completion
Whole-branch review → **ADR-041** (`docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md`; coordinate the number with A's ADR-040) → flip the spec to Accepted-implemented → update [`rc-bridge/README.md:63`](../../rc-bridge/README.md) (the "does NOT register as a neighbors peer" note → "bridge workers CAN now be peers via `spawn_peer {backend:'bridge'}`") → update `managed-agents-api/README.md` → the S0 index + the handover roadmap ([`2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) §8 "B" row → done, "C2" → subsumed/done).
