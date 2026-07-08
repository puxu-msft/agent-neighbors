# Spec B — adversarial review 01 + resolution
# 规格 B —— 对抗性复审 01 + 处置

**Date:** 2026-07-08 · **Reviewer:** independent adversarial subagent (ecc:architect, guided by the project axis) · **Subject:** [`2026-07-08-ma-native-b-rc-bridge-peer.md`](2026-07-08-ma-native-b-rc-bridge-peer.md) (Draft) · **Verdict at review:** "wire NOT yet sufficient to plan against — two load-bearing holes." · **Resolution:** ALL findings adopted; two BLOCKERs settled (one by a follow-up billed probe, one by a rewrite); spec revised. Re-review closure recorded at the bottom.

Per `record-not-adopted`: every finding is listed with its disposition. All were ADOPTED (none rejected) — the review was correct on all counts; I verified the two sharpest structural claims (BLOCKER-1 re-mint path, BLOCKER-2 allowlist-mode gate) directly against code before accepting.

## BLOCKERs

**BLOCKER-1 — §4.6 reawaken re-mint path does not exist.** Bridge lease-reclaim is rc-bridge-internal ([control-plane.mjs:47](../../rc-bridge/api/control-plane.mjs#L47)) and never reaches ma-api's in-proc `workerTokens.mint` (cloud's re-mint at [server.ts:658-665](../../managed-agents-api/routes/server.ts#L658)). Verified: `cbFields()` re-mint fires only inside the in-proc `reawaken()`, unreachable from bridge reclaim. → **ADOPTED.** §4.6 rewritten: two honest cases (worker-dies-ma-alive = in-memory token stays valid, NO re-mint needed; ma-api-restart = observable `operator` downgrade, a NAMED follow-up Q5 for a true fix). BP8 re-scoped to assert the invariant + the non-faked downgrade, and to assert NO component silently re-mints.

**BLOCKER-2 — §4.4 permission recipe unproven + cloud precedent non-transferable.** The spike only proved reach via data-plane auto-approve (the mechanism §6 rejects); the allowlist recipe was extrapolated. Cloud's `mcp__ma-peers__*` allowlist is added ONLY in `allowlist` mode ([server.ts:586-587](../../managed-agents-api/routes/server.ts#L586) "Never in inherit/isolated"), but the spike used isolated. Verified both. → **ADOPTED + SETTLED BY PROBE.** Ran a follow-up billed micro-probe (`SPIKE_ALLOWLIST=1`, ~$0.21): `--allowedTools mcp__ma-peers__* --strict-mcp-config` in the bridge argv, NO auto-approve → the worker's tool call went through. §4.4 now cites the proof; §4.1a pins the bridge peer to `allowlist` mode (which is exactly isolated-dir + allowlist in one — [types.ts:48](../../managed-agents-api/core/types.ts#L48)), resolving the mode mismatch.

## MAJORs

**MAJOR-3 — §4.1 vs §4.5 config-dir contradiction.** §4.1 said bridge does NOT share config-dir resolution; §4.5 required bridge to HAVE an isolated config-dir. Verified `resolveWorkerConfigDir` is `isCloud`-gated. → **ADOPTED.** §4.1 precise re-scoping (three separate concerns, only claude-child ones stay cloud-only); §4.1a explicitly runs config-dir resolution for a callback-capable bridge peer.

**MAJOR-4 — allowlist(§4.4) vs isolated(§4.5) mutually exclusive modes.** → **ADOPTED.** Resolved by §4.1a pinning `allowlist` mode, which IS "isolated dir + allowlist" together — one mode satisfies both. The apparent conflict was the draft not naming the mode.

**MAJOR-5 — claude_session_id reconciliation channel doesn't exist → BP6 cross-check unsatisfiable.** ma-api learns the worker's self-assigned sid from nowhere; `handleWorkerEvent` only translates. Verified. → **ADOPTED.** New §4.2a: `handleWorkerEvent` extracts the `system/init` `session_id` and writes it into `ma:runtime.claude_session_id` via a new store-update seam. New BP9 tests it. BP6 now depends on it having fired.

**MAJOR-6 — §3 mislabels the token→worker path "(spike: settled)".** The spike used a tokenless config (`caller:operator`); the `${VAR}`→header interpolation over `--sdk-url` is unproven until BP5. Verified against spike.mjs + FINDINGS. → **ADOPTED.** §3 caveat rewritten; BP5 explicitly named as the load-bearing wire; FINDINGS updated.

**Gap 4 / Gap 5 (raised under §2) — two more injection points.** `/work/poll` truncates the item + self-mints ([control-plane.mjs:54-63](../../rc-bridge/api/control-plane.mjs#L54)); the orchestrator has its OWN `spawnWorker` that discards new fields ([orchestrator.mjs:31-41](../../rc-bridge/broker/orchestrator.mjs#L31)) and is the REAL path (not ccr-ingress's `spawnWorker`). Verified — this also refutes the "C2 cwd already done" claim. → **ADOPTED.** §2 gains gaps 4 & 5 + the C2 correction; §4.3/§4.4 target both seams + both `spawnWorker`s; §7 adds double-implementation drift as a first-class risk; BP3/BP4 assert both.

## MINORs (all adopted)
- **MINOR-7** secret token in redis queue → §7 redefined-security ALERT + Q1/Q5 stance.
- **MINOR-8** bridge mcp-config temp-file leak → new §4.7 cleanup owner.
- **MINOR-9** `work.test.mjs:13` byte-pin breaks → BP3 explicitly updates it.
- **MINOR-10** `spawnEnvFor` unconditional `ccr-poc-test` namespace footgun → §4.4 + Q4.
- **MINOR-11** Q1 carry-channel couples to remote posture → Q1 note not to foreclose remote.

## Re-review closure (2026-07-08) — AGREED-RESOLVED
Returned to the SAME reviewer with the revised spec. **Verdict: "the wire is NOW sound enough to write an implementation plan against."** Every prior finding marked AGREED-RESOLVED after code re-verification:
- **BLOCKER-2** — probe has no hole (`spike.mjs` `caps=[]` in the allowlist branch = genuinely no auto-approve); §4.4 doesn't overclaim (token→worker still gated to BP5).
- **BLOCKER-1** — §4.6 two-case rewrite is honest; the reviewer added a strengthening observation (reclaim only happens pre-terminal, so `onSessionTerminal`→`revoke` hasn't run — that's WHY the token survives in case-1; the interaction is more robust than §4.6 spelled out).
- **MAJOR-3/4** — verified against `resolveWorkerConfigDir` (isolated/allowlist → persistent dir) + the allowlist-mode flag gate: `allowlist` genuinely yields both.
- **MAJOR-5** — the `handleWorkerEvent` seam is real (raw payload in hand pre-translate).
- **Gaps 4/5, MINORs 7-11** — all confirmed addressed.

**Four NEW minor items the reviewer raised (all non-blocking; disposition):**
1. §4.2a overclaimed the spike's `system/init` evidence (the spike recovered the sid from the MESH, not a captured init line) → **FIXED**: §4.2a reworded to "protocol invariant; confirmed at plan/BP9, not asserted from the spike."
2. §4.4 could mislead into DUPLICATING arg-building into the orchestrator → **FIXED**: §4.4 reworded to name `spawnArgsFor`/`spawnEnvFor` as the shared source of truth; wrappers only thread inputs.
3. §4.7 "already handles ack/stop/lease-expiry" overstated → **FIXED**: retargeted to the orchestrator's real `child.on('exit')` + `ack` hooks.
4. Stale `server.ts` line numbers (~20-35 low) → **FIXED**: §4 gains a line-number note (anchor by symbol; plan re-anchors), §4.1/§4.1a refs switched to symbol names.

Closure reached; spec flipped to **Accepted (spec-level)**. Proceeding to the plan.
