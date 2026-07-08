# Spike FINDINGS — B: rc-bridge worker as a first-class peer

**Date:** 2026-07-08 · **Verdict:** ✅ ALL THREE UNKNOWNS SETTLED · **Billed:** 2 real turns (~$0.16 + ~$0.34 failed first attempt) on the user's own channel (pre-approved). · Harness: [`spike.mjs`](spike.mjs), design [`DESIGN.md`](DESIGN.md).

## Verdict

A REAL `--sdk-url` data-plane bridge worker, spawned via the full ma-api → rc-bridge engine → ccr-ingress composition, carrying an injected `--mcp-config` (ma-peers → ma-api loopback `/mcp`) + a curated intercom config-dir:

- **U1-reach ✅ (billed oracle).** The worker honored `--mcp-config` (init showed `ma-peers` server `connected`), its native MCP client emitted `tool_use` for `mcp__ma-peers__list_sessions`, and the call reached ma-api's loopback `/mcp` — proven by ma-api's OWN `observeToolCalls` firing with `{toolName:"list_sessions", caller:"operator"}`. Ground truth = ma-api's record, not the worker's words. A `--sdk-url` worker's plain-loopback http MCP calls work exactly like a cloud worker's (the ccr-ingress session transport and the `--mcp-config` http egress are INDEPENDENT).
- **U3-mesh ✅ (billed oracle).** The worker ran its SessionStart hooks and registered in the ephemeral intercom mesh as alias `violet-mole` — `self` + `beat` records present under claude's own sid (`c9d6c0d2…`), read DIRECTLY from redis. Bridge workers ARE isolated-config-mode-capable (the spike used a curated `CLAUDE_CONFIG_DIR` + a worker cwd pinning `STORAGE_BACKEND`), no permissive-inherit wedge.
- **U2 handoff ✅ (code-settled, no probe needed).** Both work-queue backends carry the work item OPAQUELY (`engine/work-queue/memory.mjs` pushes the object; `redis.mjs` does `JSON(item)` RPUSH/LPOP). ma-api's `enqueueWork({id,sessionId,...extra})` threads arbitrary identity fields → `claim` → `/work/poll` (`engine/work.mjs spawnFieldsFor` → `api/control-plane.mjs`) → orchestrator → `ccr-ingress/src/spawn.mjs`.
- **U1-auth ✅ (code-settled).** `mcp/auth.ts resolveCaller` inspects ONLY the `Authorization: Bearer`, transport-independent, registry-first. A bridge worker presenting a per-worker minted token resolves as `{kind:"worker",…}` byte-identically to a cloud worker. The spike used a tokenless config → `caller:"operator"`; the impl injects `MA_MCP_WORKER_TOKEN` (via `--mcp-config` `${VAR}` interpolation, same as cloud) → `caller:"worker"`.

## LOAD-BEARING FINDING (must shape the plan): the bridge worker's permission gate lives on the DATA PLANE, not ma-api

The FIRST spike run HUNG (no turn result in 120s) despite the worker connecting, honoring `--mcp-config`, and emitting the `tool_use`. Root cause (systematic-debugging, not a patch): the worker ran in `permissionMode: default`, so `mcp__ma-peers__list_sessions` raised a `can_use_tool` **control_request over the ccr-ingress data-plane control wire** — which ma-api NEVER sees. The turn blocked on an unanswered permission gate. It only completed once the ingress enabled the `toolMitm` auto-approve capability (`CCR_AUTO_APPROVE`).

**Architectural contrast the plan MUST reckon with:**
- **Cloud worker** (`cloud-driver/session.ts`): the in-proc `Session` mediates `can_use_tool` ITSELF (`handleCanUseTool` → surfaces MA `requires_action` → the caller answers). Additionally, in `allowlist` mode it adds `mcp__ma-peers__*` to `--allowedTools` (routes/server.ts:566) so no gate fires at all.
- **Bridge worker**: connects to ccr-ingress; its `can_use_tool` goes over the DATA-plane control channel, owned by ccr-ingress (the orchestrator/broker), NOT ma-api. So making `mcp__ma-peers__*` callable on the bridge path needs ONE of:
  1. **`--allowedTools mcp__ma-peers__*` (+ `--permission-mode` / strict-mcp-config) in the bridge spawn argv** — so the worker never raises a gate (mirrors cloud's allowlist; self-contained in the spawn contract, no data-plane dependency). **← recommended: keeps the peer-callback capability independent of whatever CCR capabilities the deployment's data plane runs.**
  2. rely on the data plane's `CCR_AUTO_APPROVE` (`toolMitm`) — but that's a property of the ccr-ingress deployment, not something ma-api's identity wiring can guarantee, and it auto-approves ALL tools (broader than intended).

  The spec should pick (1) as the contract (bounded, ma-api-owned) and document (2) as the data-plane's orthogonal concern. Note the spike PROVED reachability via (2) only because it plays both roles in one process; a real bridge deployment shouldn't have to enable blanket auto-approve just to let a peer call `ma-peers`.

## Other observations
- **Bridge sessions have NO `ma:runtime` today** (`isCloud` guards it, routes/server.ts:865) → no persisted `claude_session_id`, depth, tree_id, parent. B must persist an identity tuple for a callback-capable BRIDGE session too (widen the `isCloud`/`callbackCapable` gates at routes/server.ts:785/822). The spike discovered claude's sid from the mesh instead (bridge doesn't record it), confirming the gap.
- The worker's claude session-id (`b09c…`, `c9d6…`) is the worker's OWN UUID, NOT the ma-api `--session-id` (`session_01KX…`) — consistent with the rc-bridge README note. The mesh registers under claude's own sid; ma-api's per-worker token binds the ma id. B's identity tuple must record both to cross-check (like S5's `claude_session_id` in ma:runtime).
- Injection points confirmed by code-reading + the passing spike (see DESIGN.md Seams). C2 (cwd) is already threaded through `spawnWorker({cwd})`; the spike passed `cwd: workerCwd`.

## What the spec/plan now safely claim
The acceptance (bridge worker carries own id+parent, calls back with unforgeable identity, appears in intercom `list` + reachable by `send`) is ACHIEVABLE by reusing S5's machinery + threading identity through the U2 handoff + adding the `mcp__ma-peers__*` allowlist to the bridge spawn argv. No remaining wire unknowns.

## Follow-up billed micro-probe (2026-07-08) — settle BLOCKER-2 (permission recipe)

Prompted by the spec's adversarial review (which correctly flagged that the allowlist recipe was UNPROVEN and that cloud's `mcp__ma-peers__*` allowlist is added ONLY in `allowlist` mode — [routes/server.ts:586-587](../../managed-agents-api/routes/server.ts#L586) "Never in inherit/isolated" — so cloud did NOT prove it for the mode the spike used).

Re-ran the spike with `SPIKE_ALLOWLIST=1`: the spawn argv carries `--allowedTools mcp__ma-peers__* --strict-mcp-config` AND the ingress runs **NO** auto-approve (`toolMitm` OFF). Result: **PASS** (~$0.21) — the `--sdk-url` worker's `list_sessions` call went through with no `can_use_tool` hang and reached ma-api `/mcp` (`indigo-stoat` joined the mesh too). 

**SETTLED:** the `--allowedTools mcp__ma-peers__* --strict-mcp-config` allowlist in the BRIDGE SPAWN ARGV alone suppresses the data-plane permission gate — it is ma-api/spawn-contract-owned, independent of the deployment's `CCR_AUTO_APPROVE`. This is the §4.4 contract, now proven for the bridge shape (not extrapolated from cloud's allowlist-mode-only precedent). `--permission-mode` was NOT needed (default mode + a matching allowlist suffices). Note: the spike still used a tokenless `ma-peers` config (`caller:"operator"`); the token→`caller:"worker"` link (U1-auth) remains a cloud-analogy assumption verified only at the impl's BP5 billed run — see the review's MAJOR-6 (FINDINGS' U1-auth is "code-settled for resolveCaller logic" but the `${VAR}`→header interpolation over the `--sdk-url` shape is proven only at BP5).

