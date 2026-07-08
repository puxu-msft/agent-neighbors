# Spec B — rc-bridge worker as a first-class peer
# 规格 B —— rc-bridge worker 成为一等 peer

**Status:** Draft · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S5 (worker identity & peer comms — the machinery B REUSES), S1 (per-session argv), S3 (worker config-dir + `MA_WORKER_CONFIG_MODE`), ADR-004 (the bridge execution backend) · **Subsumes:** C2 (cwd/spawn_mode into the bridge orchestrator) · **Decision:** ADR-041 (on completion; A reserves ADR-040) · **Spike:** [`../../exp/2026-07-08-ma-bridge-peer/FINDINGS.md`](../../exp/2026-07-08-ma-bridge-peer/FINDINGS.md) · **Convention:** bilingual, English first.

> **Spike note (2026-07-08, real claude 2.1.197, billed — [FINDINGS.md](../../exp/2026-07-08-ma-bridge-peer/FINDINGS.md)).** All wire unknowns SETTLED. A real `--sdk-url` data-plane bridge worker, spawned through the full ma-api → rc-bridge engine → ccr-ingress composition, (1) HONORED an injected `--mcp-config` and its native MCP client called `mcp__ma-peers__list_sessions` back into ma-api's loopback `/mcp` (proven by ma-api's own `observeToolCalls`), and (2) ran its SessionStart hooks to register in an ephemeral intercom mesh (self/beat under claude's own sid, read straight from redis). The token/url HANDOFF (U2) and callback AUTH (U1-auth) are code-settled (opaque work-item passthrough; transport-independent `resolveCaller`). **Load-bearing finding:** the bridge worker's `can_use_tool` permission gate goes over the ccr-ingress DATA PLANE, not ma-api — the first run hung until auto-approve was enabled; the spec's contract (§4.4) makes the peer tools callable via a spawn-argv allowlist so the capability is ma-api-owned, not dependent on the data plane's blanket auto-approve.

## 1. Goal / 目标

**One line.** ma-api's **cloud** workers became first-class peers in S5 (token-derived identity, per-tree `/mcp` drive, intercom mesh membership) — but that machinery was wired into the **cloud** spawn (`cloud-driver/session.ts`) only. A `bridge`-type session's worker runs on the **rc-bridge data plane** (via `createBridgeDriver` → the injected engine → `ccr-ingress/src/spawnWorker`), a path the S5 wiring never touches. **Extend S5 to the bridge path:** give a bridge worker its own token-derived identity + the `ma-peers` `/mcp` callback + project cwd + intercom mesh membership, **by REUSING S5's machinery** (worker-tokens registry, `ma-peers` config shape, identity env, per-tree ownership/depth) threaded across the ma-api → rc-bridge → ccr-ingress boundary. Permissive/opt-in consistent with S3/S5; never a subset.

**一句话。** ma-api 的 **cloud** worker 在 S5 已成为一等 peer(token 派生身份、per-tree `/mcp` 驱动、intercom mesh 成员)——但那套机制只接进了 **cloud** spawn(`cloud-driver/session.ts`)。`bridge` 型会话的 worker 跑在 **rc-bridge 数据面**(经 `createBridgeDriver` → 注入的 engine → `ccr-ingress/src/spawnWorker`),S5 的接线从未触及此路径。**把 S5 延伸到 bridge 路径:** 给 bridge worker 自己的 token 派生身份 + `ma-peers` `/mcp` 回调 + 项目 cwd + intercom mesh 成员资格,**复用 S5 机制**(worker-tokens 注册表、`ma-peers` 配置形状、身份 env、per-tree 归属/depth),跨 ma-api → rc-bridge → ccr-ingress 边界穿线。与 S3/S5 一致的宽松/opt-in;绝不做子集。

**What "first-class peer" means here (mirrors S5's A7).** A bridge session's worker (a) carries its OWN ma id + honest parent + tree_id + depth, (b) calls back into ma-api `/mcp` (drives a tree sibling / spawns a sub-peer) bearing an UNFORGEABLE per-worker token that `resolveCaller` attributes to it, (c) appears in a real intercom `list` and is reachable by `send`. Byte-for-byte the same acceptance S5 proved for cloud, now over the bridge transport.

## 2. Why bridge workers aren't peers today (traced) / 为何今天 bridge worker 不是 peer(已溯源)

Three concrete gaps, all confirmed by code-reading + the spike:

1. **The callback-capability gate excludes bridge.** [`routes/server.ts:822`](../../managed-agents-api/routes/server.ts#L822) — `const callbackCapable = isCloud && sopts?.callbackCapable === true`, and `isCloud = cfg.type !== "bridge" && cfg.type !== "codex"` ([:785](../../managed-agents-api/routes/server.ts#L785)). A bridge session can NEVER be callback-capable → no token minted, no identity env, no `ma-peers` config.
2. **Bridge sessions persist NO `ma:runtime`.** The identity tuple (`claude_session_id`, `depth`, `parent`, `tree_id`, `cwd`) is written only when `isCloud` ([:865](../../managed-agents-api/routes/server.ts#L865)). A bridge session stores plain caller metadata → nothing for a reawaken/audit to read back.
3. **The bridge dispatch enqueues a bare work item.** [`bridge-driver/index.ts start()`](../../managed-agents-api/bridge-driver/index.ts) enqueues `{id, sessionId}` only; `ccr-ingress/src/spawn.mjs spawnWorker` sets a FIXED env (`CLAUDE_CODE_ENVIRONMENT_KIND:"bridge"`, epoch, ingress token) with NO S5 identity env and NO `--mcp-config`. The token/url never leave ma-api.

## 3. What B REUSES unchanged (do NOT rebuild) / B 原样复用(不重建)

- **`mcp/worker-tokens.ts`** — `mint(sessionId, depth, treeId)`/`resolve`/`revoke`. B mints for a BRIDGE session identically.
- **`mcp/auth.ts resolveCaller`** — transport-independent Bearer→identity. A bridge worker's token resolves to `{kind:"worker",…}` with no change (spike: settled).
- **`core/mcp-config.ts buildMcpConfig(servers, callbackCapable)`** — the `ma-peers` entry with `${MA_MCP_URL}`/`${MA_MCP_WORKER_TOKEN}` `${VAR}` interpolation. B writes this file and hands its PATH to the bridge spawn.
- **`mcp/tools.ts` + per-tree ownership/depth/quota** — the callback surface + `depthCheck` chokepoint + `MA_MCP_MAX_DEPTH`. A bridge worker's callback is authorized/attributed/audited identically.
- **The identity env set** (`CLAUDE_CODE_REMOTE_SESSION_ID`, `MA_MCP_URL`, `MA_MCP_WORKER_TOKEN`, `MA_PARENT_SESSION_ID`, `MA_MCP_SPAWN_DEPTH`) — SAME variable names + semantics as `cloud-driver/session.ts start()`; only the INJECTION SITE differs (ccr-ingress spawn env vs in-proc Bun.spawn env).

So B is a HANDOFF + injection-point change, plus widening two gates — NOT new identity logic.

## 4. Behavior / 行为

### 4.1 Callback-capability for a bridge session / bridge 会话的回调能力
Widen the gate so a bridge session spawned callback-capable (via the `/mcp` `spawn_peer` tool passing trusted `sopts.callbackCapable`, exactly as cloud) mints a per-worker token and derives its depth/parent/tree_id through the SAME `createSessionInternal` chokepoint. A `/v1` bridge create (no `sopts`) stays non-callback, unchanged. The `isCloud`-guarded blocks that B needs on the bridge path (claude session-id, `ma:runtime` persistence, token mint) are re-scoped from "cloud only" to "cloud OR callback-capable bridge" — precisely, not by flipping `isCloud` (which also drives claude-child-only concerns like the config-dir resolution and the live-id collision guard that bridge does NOT share).

### 4.2 Identity persistence for a bridge peer / bridge peer 的身份持久化
A callback-capable bridge session persists an `ma:runtime` tuple: `{claude_session_id?, depth, parent, tree_id, cwd, mode?}`. Note the worker's claude session-id is the worker's OWN UUID assigned data-plane-side (spike: `b09c…`, distinct from the ma `--session-id`); ma-api may not know it at create time. B records what it knows at create (depth/parent/tree_id/cwd) and — see §4.6 — the claude sid is reconciled if/when the worker reports it (the mesh registers under it). tree_id inheritance + parent honesty (worker's id or `operator`) reuse S5's rules verbatim.

### 4.3 The cross-component handoff (U2) / 跨组件穿线
ma-api's bridge dispatch puts the identity payload on the enqueued work item: `{id, sessionId, workerToken, mcpUrl, parent, treeId, depth, cwd, mcpConfig}` (the `ma-peers` config JSON, or its materialized content). Both work-queue backends carry the item opaquely (memory: object; redis: `JSON(item)`), so it survives `claim` → `/work/poll` unchanged. `engine/work.mjs spawnFieldsFor` + `api/control-plane.mjs` `/work/poll` extend the spawn descriptor with the identity fields; `broker/orchestrator.mjs` passes them into `spawnWorker`.

### 4.4 The bridge spawn contract (ccr-ingress) / bridge spawn 契约
`ccr-ingress/src/spawn.mjs` gains (all guarded — set only when provided, so the existing bare-bridge E2E is byte-unchanged):
- `spawnEnvFor` adds the S5 identity env (`CLAUDE_CODE_REMOTE_SESSION_ID`, `MA_MCP_URL`, `MA_MCP_WORKER_TOKEN`, `MA_PARENT_SESSION_ID`, `MA_MCP_SPAWN_DEPTH`) when an `identity` payload is present.
- `spawnArgsFor` / `spawnWorker` adds `--mcp-config <path>` (the `ma-peers` config) AND — the load-bearing spike finding — `--allowedTools mcp__ma-peers__*` (+ `--strict-mcp-config` and the appropriate `--permission-mode`) so the worker's peer-tool calls do NOT raise a `can_use_tool` gate on the ccr-ingress data-plane control wire. The cloud path does this via its allowlist ([routes/server.ts:566](../../managed-agents-api/routes/server.ts#L566)); the bridge path MUST self-contain it, because the `can_use_tool` gate is owned by ccr-ingress (the data plane), NOT ma-api, and relying on the deployment's blanket `CCR_AUTO_APPROVE` (a) isn't guaranteed and (b) over-approves ALL tools. `cwd`/`configDir` params ALREADY exist (C2 largely done) — ma-api threads the project cwd (`cfg.cwd`, S1) through.

### 4.5 Mesh membership (U3) / mesh 成员资格
Same recipe as S5 P5: cwd=project + a config that loads the project `.claude` (intercom) + reachable redis + the repo-anchor namespace. The spike confirmed a bridge worker runs SessionStart hooks and registers under claude's own sid with NO extra wiring beyond cwd+config+redis. B does not add mesh logic — it ensures the bridge spawn threads cwd + config-dir so the worker's own hooks join the mesh. Permissive-inherit wedge footgun (S3): a heavy `~/.claude` can wedge a headless turn — the isolated/allowlist config-dir path (which B threads) avoids it.

### 4.6 Reawaken / lifecycle / 复苏与生命周期
A bridge session is not resumed by ma-api spawning a `--resume` child (that's the cloud path); the rc-bridge lease-reclaim re-dispatches its work item (ADR-013). For a callback-capable bridge peer, the identity payload must be RE-DERIVABLE on re-dispatch: the token is re-minted (S5 F6 — `mint` supersedes) from the persisted `ma:runtime` tuple, and the handoff re-threads it. B specifies that the bridge dispatch reads `ma:runtime` to rebuild the identity payload on both create and re-dispatch, so a reclaimed bridge worker re-presents a fresh valid token (never a stale one). Token revocation on terminal reuses S5's `onSessionTerminal` hook.

## 5. Acceptance criteria (BP1–BP8) / 验收标准

- **BP1 — callback-capable bridge session.** A bridge session created via `/mcp spawn_peer` (callback-capable) mints a per-worker token + derives depth/parent/tree_id through `createSessionInternal`. `$0` test: the token registry has an entry bound to the bridge session's id/depth/tree; a `/v1` bridge create mints NONE.
- **BP2 — identity persisted.** The callback-capable bridge session's `ma:runtime` carries `{depth, parent, tree_id, cwd}` (+ `claude_session_id` once known). `$0` test: `readRuntime` returns the tuple; a non-callback bridge session carries plain metadata (unchanged).
- **BP3 — handoff threaded.** The enqueued work item + the `/work/poll` spawn descriptor + the orchestrator `spawnWorker` call carry `{workerToken, mcpUrl, parent, treeId, depth, cwd, mcpConfig}`. `$0` test: a fake engine captures the enqueued item and asserts the fields; `spawnFieldsFor` output includes them.
- **BP4 — spawn env + argv.** `ccr-ingress/src/spawn.mjs` emits the S5 identity env + `--mcp-config` + `mcp__ma-peers__*` allowlist when an identity payload is present, and is BYTE-UNCHANGED when absent (the bare-bridge contract). `$0` test: `spawnEnvFor`/`spawnArgsFor` snapshot both branches.
- **BP5 — callback reaches ma-api with unforgeable identity (LIVE, billed).** A real bridge worker calls `mcp__ma-peers__*` back into ma-api `/mcp`; `resolveCaller` attributes it to the worker (`caller.kind === "worker"`, its sessionId/tree). Oracle: an engine-side store row (a sub-peer under the worker's parent/tree — like S5 P4) OR `observeToolCalls` with `caller.kind==="worker"`. Spike proved reach with `caller:"operator"` (tokenless); the impl's token makes it `worker`.
- **BP6 — mesh join + reachability (LIVE, billed).** A real bridge worker registers in a real intercom mesh (redis oracle: self/beat/alias under claude's sid, sid cross-checks ma:runtime) and is reachable by an independent `send` landing in its inbox — mirrors S5 P5.
- **BP7 — bare-bridge path unaffected.** A NON-callback bridge session (the existing `/v1` path) spawns byte-identically to today (no identity env, no `--mcp-config`, no allowlist). The existing `scenarios/bridge-turn-e2e.mjs` still passes.
- **BP8 — reawaken re-mints (test).** A reclaimed callback-capable bridge work item re-derives the identity payload from `ma:runtime` with a FRESH token (no stale token resolves). `$0` test: simulate re-dispatch, assert the prior token is superseded + the new payload is complete.

## 6. Non-goals / 非目标
- **Remote bridge worker reachability.** The spike targets a LOCAL bridge worker (loopback `/mcp`). A remote data-plane worker needs a routable `MA_MCP_URL` + `MA_MCP_TOKEN` (S4 already supports `MA_BIND=0.0.0.0` + token + the non-loopback guard). B documents remote as a deployment posture; it does not build remote transport.
- **Changing `SessionStatus` or SDK-visible session shape (Role-4).** Identity rides in `ma:runtime` (a JSON string) + the spawn env/argv (files/env), NEVER new SessionObj fields.
- **Blanket data-plane auto-approve as the peer-tool mechanism.** B uses a bounded `mcp__ma-peers__*` allowlist in the spawn argv (§4.4); the data plane's `CCR_AUTO_APPROVE` is orthogonal.
- **codex-type peers.** Same-shaped gap for codex; out of B's scope (its own follow-up).

## 7. Risks / 风险
- **Cross-component drift.** Three components (ma-api, rc-bridge, ccr-ingress) must agree on the identity-payload field names. Mitigation: test the lower member first (ccr-ingress spawn contract → rc-bridge handoff → ma-api dispatch), a single documented field set, and the `$0` snapshot tests at each seam (BP3/BP4).
- **The permission gate.** If the `mcp__ma-peers__*` allowlist/permission-mode is wrong, the worker silently hangs on an unanswered `can_use_tool` (the spike's first-run symptom). Mitigation: BP5's live test IS the regression guard; the allowlist is asserted in BP4.
- **Reawaken token staleness.** A reclaimed worker presenting a stale token → `resolveCaller` returns operator (silent downgrade). Mitigation: BP8 asserts re-mint supersedes; S5's `mint` already supersedes by construction.

## 8. Open questions (settle in the plan) / 待定(计划阶段敲定)
- **Q1 — carry channel for the `ma-peers` config.** Put the config JSON on the work item (self-contained, but the token is in redis when the redis backend is used — acceptable? the ingress token already rides there) vs. re-derive + write the file broker-side. Lean: config JSON with `${VAR}` placeholders on the item (the token rides in the env fields, interpolated by claude — the file itself carries no secret), matching S5's placeholder design. The plan pins this.
- **Q2 — permission-mode value.** Exact `--permission-mode` + `--allowedTools`/`--strict-mcp-config` combination for the bridge argv that makes `mcp__ma-peers__*` callable without over-permitting other tools. The plan verifies against the cloud allowlist recipe + a billed re-run.
