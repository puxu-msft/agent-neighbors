# ADR-041 — rc-bridge worker as a first-class peer

# ADR-041 —— rc-bridge worker 成为一等 peer

> **⚠️ Identity mechanism SUPERSEDED IN PART (2026-07-11) by [ADR-040 — transparent peer identity](2026-07-11-ma-transparent-peer-identity.md).** This ADR's bridge callback identity was a per-worker `workerToken` (the ma-peers `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}` credential + registry). Transparent-id retires it: the bridge peer discriminator is now an explicit `callbackCapable` wire field on the work item, and the callback credential is the peer's OWN ma id (the base `sessionId`, injected as `MA_MCP_SESSION` / `X-MA-Peer-Session`) — no token, no registry. Everything else here (isolated config-dir, bypass, mesh seed, the 3-repo handoff shape) is current. (`dont-lose-history`.)

**Status:** Accepted-implemented (2026-07-09) · **Part of:** [S0 native-fidelity index](../specs/2026-07-05-ma-native-fidelity-index.md) · **Spec:** [B — rc-bridge worker as a first-class peer](../specs/2026-07-08-ma-native-b-rc-bridge-peer.md) · **Plan:** [B plan](../plans/2026-07-08-ma-native-b-rc-bridge-peer-plan.md) · **Builds on:** ADR-004 (bridge execution backend), ADR-039 (S5 worker identity & peer comms — the machinery B REUSES) · **Subsumes:** C2 (cwd/spawn_mode into the bridge orchestrator) · **Convention:** bilingual, English first.

## Context / 背景

Before B, only a **cloud** worker (an in-process `claude` child spawned by `cloud-driver/session.ts`) could be a callback-capable neighbors peer: it minted a per-worker token, carried the `ma-peers` `--mcp-config`, joined the intercom mesh, and called back into ma-api's `/mcp` with an unforgeable per-tree identity (S5 / ADR-039). A **bridge** worker — spawned out-of-process through the rc-bridge engine → ccr-ingress data plane (ADR-004) — could NOT: its identity env is owned by ccr-ingress (the broker), not ma-api, and ma-api's identity plumbing (`isCloud` gate) explicitly skipped it. The rc-bridge README stated bridge workers "do NOT register as a neighbors peer."

B closes that gap: a bridge worker can now be spawned as a first-class callback-capable peer, reusing S5's machinery (worker-token registry, `ma-peers` config shape, identity env, per-tree ownership) and threading the identity across the three-component handoff (ma-api → rc-bridge engine → ccr-ingress spawn).

在 B 之前，只有 **cloud** worker（`cloud-driver/session.ts` 在进程内 spawn 的 `claude` 子进程）能成为具回调能力的 neighbors peer。**bridge** worker（经 rc-bridge engine → ccr-ingress 数据面在进程外 spawn，ADR-004）不能：它的身份环境由 ccr-ingress（broker）拥有而非 ma-api，且 ma-api 的身份装配（`isCloud` 门）显式跳过了它。B 填补该缺口：bridge worker 现在可作为一等回调 peer 被 spawn，复用 S5 机制并把身份穿过三组件交接。

## Decisions / 决策

### 1. Operator entry point — an explicit `backend` param on `spawn_peer` / 入口:显式 backend 参数

A new top-level `backend` param on the `spawn_peer` MCP tool (`enum:["cloud","bridge"]`, default `"cloud"`). `backend:"bridge"` opts a peer into the out-of-process bridge backend. It is **gated on an injected rc-bridge engine** (absent → a clean `[spawn_peer denied] bridge backend requires an injected rc-bridge engine`, mints nothing), and flows `type:"bridge"` into the minted environment so `createSessionInternal` takes the bridge branch WITH the trusted `sopts.callbackCapable`. The ADV-5 implicit-`config.type` pin **stays** (a caller's `config:{type:"bridge"}` buried in the passthrough is still ignored — only the explicit `backend` param opts in). Permissive-by-explicit-opt-in.

### 2. Cross-component identity handoff (U2) / 跨组件身份交接

A callback-capable bridge session rides a **canonical identity payload** on its rc-bridge work item: `{workerToken, mcpUrl, parent, treeId, depth, cwd, configDir, permissionMode, mcpConfig}`. The field names are the **single contract** across all three components — ma-api enqueues them (`bridge-driver` `BridgeWorkIdentity`), rc-bridge lifts them whole at `/work/poll` (`engine/work.mjs` `IDENTITY_FIELDS` + `spawnFieldsFor`, no truncation) → the orchestrator's `buildSpawnInvocation` → ccr-ingress's shared `spawnArgsFor`/`spawnEnvFor` builders. The only transformation is two renames at the orchestrator seam (`sessionId→remoteSessionId`, `depth→spawnDepth`) that `spawnEnvFor` destructures exactly. `mcpConfig` is the `ma-peers` config **content** (JSON with literal `${VAR}` placeholders — the orchestrator writes+unlinks a scratch file; the real token rides only the child env). A cross-package test imports rc-bridge's `IDENTITY_FIELDS` directly and asserts the ma-api payload equals it — a live drift guard, so a rename on either side breaks CI.

### 3. Permission model — `isolated` config-mode + `bypassPermissions` (allowlist REVERSED) / 权限模型

A callback-capable bridge peer runs **`isolated`** config-mode (a persistent per-session `CLAUDE_CONFIG_DIR` for mesh membership + no permissive-inherit wedge) **+ `--permission-mode bypassPermissions`** (the data-plane `can_use_tool` gate). The two are orthogonal.

**Why bypass, not allowlist (two billed spike probes).** A bridge worker's `can_use_tool` gate lives on the **ccr-ingress data plane**, not ma-api. A first probe proved `--allowedTools mcp__ma-peers__* --strict-mcp-config` in the spawn argv suppresses the gate for `ma-peers` — but the plan-review found that recipe makes a DEFAULT peer (auto-minted `tools:[]` agent) a **SUBSET**: its own `Bash`/`Read` hang on the gate. A second probe (`SPIKE_BYPASS`) settled the final recipe: `--permission-mode bypassPermissions` (NO allowlist, NO `--strict-mcp-config`, NO data-plane auto-approve) makes BOTH the peer's own built-ins AND `mcp__ma-peers__*` callable — non-subset AND callback-capable in one flag. This is EXACTLY what `spawn_peer` already defaults CLOUD peers to, so the bridge peer inherits the same permissive default with no special allowlist logic. **The `allowlist`-mode pin + the `--allowedTools` machinery were dropped entirely.**

### 4. Config-mode resolution — pin `isolated` UNCONDITIONALLY (reversing the spec's inherit-error) / 配置模式:无条件固定 isolated

**This reverses spec §4.1a's original "inherit is a create-time error" decision.** The spec anticipated that a bridge peer in `inherit` config-mode has no isolated dir to seed the mesh into, and made it a loud 400. Implementation surfaced that `MA_WORKER_CONFIG_MODE` (the knob `resolveWorkerConfigMode` reads) is unset (`inherit`) by **default** and is a **cloud-worker** knob — so the inherit-error made `spawn_peer {backend:"bridge"}` fail out-of-the-box, and conflated cloud + bridge config under one global switch.

**Decision (user, MAJOR-1):** the bridge branch pins `workerMode="isolated"` **unconditionally**, ignoring `MA_WORKER_CONFIG_MODE` entirely (the bridge peer *always* needs isolated — reading an orthogonal cloud knob to gate it was a self-imposed footgun). An explicit per-env `config_dir` is still honored. `spawn_peer {backend:"bridge"}` now just works by default.

**Not adopted:** the inherit-error path (spec §4.1a original). Rationale: it implemented the spec's *intent* (bridge always isolated) via its *letter* (error on the cloud knob's default value), but since the peer is pinned isolated regardless, the check was inspecting an irrelevant knob and blocking the happy path. The reviewer's suggested "separate `MA_BRIDGE_CONFIG_MODE` knob" was also not adopted (YAGNI — the bridge peer has exactly one legal mode today; a knob for a single value is over-design). Verified: BP1/BP2 run under `MA_WORKER_CONFIG_MODE=inherit` AND `=allowlist` and still pin `isolated`.

### 5. claude-sid reconciliation (§4.2a) / claude sid 回写

A bridge worker self-assigns its own claude session-id data-plane-side (ma:runtime holds `null` at create). When the worker's `system/init` line arrives via the composition's `ingestWorkerEvent` — the seam that already has the sessionId + store scope — ma-api reconciles it into `ma:runtime.claude_session_id` (first-non-null wins, idempotent), keeping the bridge-driver pure. The store aliases the SessionObj, so the in-place write survives `sinkFor`'s later status persists. This gives a **two-system cross-check**: BP6 proved the mesh registers the peer under exactly the sid ma-api reconciled — neither system can fabricate the other's record.

### 6. Token freshness / restart posture — honest two-case model (Q5 follow-up) / token 保鲜

The per-worker token lives in ma-api's **in-memory** registry, revoked only on genuine terminal (via the shared `onSessionTerminal` — already wired for all kinds incl. bridge). Two honestly-scoped cases:
- **Worker dies while ma-api is ALIVE (common):** the token survives; rc-bridge's internal lease-reclaim re-dispatches the SAME work item bearing the SAME token — no re-mint is needed or performed on that path.
- **ma-api RESTARTS, then a stale item is reclaimed:** the registry is empty; the token no longer resolves → `resolveCaller` returns `operator` (a SILENT downgrade — the worker keeps running but loses its peer identity). Because a bridge worker OUTLIVES ma-api (unlike cloud children), `worker-tokens.ts`'s in-memory-by-design assumption breaks for bridge — called out here. **A true fix (a reclaim-time round-trip through ma-api to re-mint) is Q5, a NAMED follow-up, NOT silently in scope.** BP8 asserts the common-case invariant + the post-restart downgrade OBSERVABLY (a fresh empty registry resolves the same token to operator, not a fabricated identity).

### 7. Secret-in-redis stance (MINOR-7) / redis 中的秘密

The redis-backed work queue carries the work item (incl. `workerToken`) opaquely (`JSON(item)`). The token is a bearer secret at rest in redis between enqueue and claim. Accepted for B (the redis instance is the deployment's trust boundary, same as any queued credential); the token is short-lived (revoked on terminal) and never logged/persisted to the durable store. A future hardening (encrypt-at-rest / mint-on-claim) is out of B's scope.

### 8. Config-dir lifecycle / 配置目录生命周期

The bridge peer's `isolated` config-dir is keyed on the ma `id` (the bridge has no claude sid at resolve time). A bridge peer **never hibernates** (`hibernateLive` is cloud-only), so its id-keyed dir is never swept by the hibernation reclaim — the same posture cloud has for a never-hibernated session. No per-peer dir leak beyond process lifetime.

## Q3 — mesh-enablement requires seeding the isolated dir (NEW follow-up) / mesh 使能需 seed

**Finding (Phase 4 BP6 + whole-branch review MINOR):** ma-api's isolated config-dir is minted **EMPTY** (`resolveWorkerConfigDir` only `mkdirSync`s). An empty dir does NOT enable intercom — the plugin must be installed/enabled, a reachable `STORAGE_BACKEND` pinned, and onboarding/trust markers present, or a headless worker won't register in the mesh. BP6's composition therefore **seeds** intercom into `work.configDir` (mirroring S5 P5's curated dir) + sets the worker cwd to a project pinning `STORAGE_BACKEND`.

This is a **mesh-enablement contract gap, NOT an identity-plumbing defect** (BP5/BP10 — identity + non-subset tools — need no seed and pass with the empty dir). A production bridge deployment that wants its peers in the mesh needs ONE of:
- **(a) ma-api seeds a minimal intercom-enabling config into the isolated dir at mint** (a small future ma-api change — makes bridge peers mesh-capable out of the box), or
- **(b) a documented deployment requirement** that the orchestrator/deployment seeds intercom into the peer's isolated config-dir before the worker boots.

B ships with (b) documented (this ADR + the spec §4.5/Q3 + the BP6 test header); (a) is a named follow-up. The identity/callback capability (BP1-BP5, BP7-BP10) is complete and unconditional; only mesh membership (BP6) carries this seed requirement.

## Consequences / 后果

- A bridge worker is now a first-class callback-capable peer via `spawn_peer {backend:"bridge"}`, proven end-to-end billed (BP5 worker-identity callback, BP10 non-subset bypass, BP6 mesh join + two-system sid cross-check + reachability; ~$0.50 total).
- The cloud/bridge dispatch split stays clean: claude-child-only concerns (in-proc `--resume` reawaken, `claudeIdBySession` collision guard) stay cloud-only; identity + config-dir extend to `callbackCapableBridge`; the ADV-5 pin holds.
- **Footgun (whole-branch NIT):** overriding away from bypass on the bridge backend (`spawn_peer {backend:"bridge", permission_mode:"default"}`) threads `--permission-mode default` with no data-plane auto-approve on this path → the peer can wedge on `can_use_tool`. The permissive default is preserved; an explicit non-bypass override on the bridge backend is at the caller's own risk (documented in spec §4.4).
- **Named follow-ups (not cut):** Q5 (post-restart token re-mint), Q3-(a) (ma-api seed-at-mint for mesh), MINOR-7 hardening (token-at-rest in redis).

## Not adopted / 未采纳

- **The inherit-error config-mode gate (spec §4.1a original)** — reversed to unconditional `isolated` (decision 4).
- **A merged `--allowedTools` allowlist for the bridge peer** — reversed to `bypassPermissions` (decision 3); the allowlist crippled a default peer's own tools (M1 subset bug).
- **A separate `MA_BRIDGE_CONFIG_MODE` knob** — YAGNI (the bridge peer has one legal mode).

---

### Follow-up (adjacent, shipped 2026-07-09) — skills-for-bridge

The bridge peer's isolated config-dir is minted empty; now that cloud workers honor agent `skills` (ADR-040 / module A+W), the bridge path materializes them too — implemented per [`../specs/2026-07-09-skills-for-bridge.md`](../specs/2026-07-09-skills-for-bridge.md) (commits `7884200`+`33c8ef2`). Because `materializeSkills` runs in the ma-api process while the bridge worker's `CLAUDE_CONFIG_DIR` is set on the data-plane host, the decisive discriminator is **filesystem visibility** (not "same host"): a shared, operator-asserted `MA_BRIDGE_SHARED_FS` gates materialization into the id-keyed isolated dir (via a `materializeSessionSkills` helper shared with the cloud path — no drift); otherwise an honest `session.notice` reports "not materialized" (declared-skills-only; empty-skills stays byte-equivalent) and shipping trees to a NOT-shared-fs (remote) data plane is a deferred Phase-2 (which MUST reuse the same guarded tree-writer). This inherits the bridge config-dir's never-swept bounded-leak posture (decision above).
