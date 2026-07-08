# Kickoff — B: rc-bridge workers as first-class peers (extend S5 to the bridge path)
# 开工 —— B:rc-bridge worker 成为一等 peer(把 S5 延伸到 bridge 路径)

Copy into a fresh session. A **module** (spike→spec→plan→exec) — a cross-component change (ma-api + rc-bridge + ccr-ingress) with a load-bearing reachability unknown. The S0–S5 stack is complete on `main`; S5 made ma-api **cloud** workers first-class peers, but **bridge** workers (spawned on the data plane, env not owned by ma-api) still aren't. B closes that. **Folds in C2** (cwd/spawn_mode into the bridge orchestrator — a prerequisite).

> **State refresh (2026-07-08, after A + plan W + W4 shipped).** Since this kickoff was first drafted, **module A (honor agent `skills`, ADR-040)** + **plan W (session.error/notice split, PageCursor list routes, operator-config_dir skills)** + **W4 (id-cursor pagination)** all landed on `main` (suite ~440 pass / 0 fail). Two consequences for B: **(1) ADR number — A took ADR-040, so B is [ADR-041](../decisions/) (next free).** **(2) A NEW parallel "extend-to-bridge" opportunity:** `materializeSkills` (module A/W) lives in `spawnCloudWorker` (cloud-only) — the **bridge spawn path does NOT materialize agent-declared skills**. W3 made `materializeSkills` general (works into any dedicated config dir); a bridge worker given a `configDir` (U3/C2 already threads `configDir` via `ccr-ingress/src/spawnWorker`) could get its skills materialized the same way. **Consider folding skills-materialization-for-bridge into B** (or record it as an explicit sibling follow-up, analogous to how B extends identity/callback to the bridge path) — do NOT silently leave bridge workers skill-less once cloud workers honor skills.

## Goal
A `bridge`-type ma-api session runs its `claude` worker on the **rc-bridge data plane** (via `createBridgeDriver` → the injected engine → `ccr-ingress/src/spawnWorker`), NOT in-proc. S5's identity/callback/mesh machinery was wired into ma-api's `cloud-driver/session.ts` spawn — which the bridge path never touches. Extend it: give a bridge worker its own token-derived identity + the `ma-peers` `/mcp` callback + project cwd + intercom mesh membership, **REUSING S5's machinery** (don't rebuild it). The rc-bridge README L63/L65 note ("bridge workers still can't be peers — a separate effort") is exactly this item.

## What S5 already built that B REUSES (do not rebuild)
- **`mcp/worker-tokens.ts`** — the per-worker token registry (`mint(sessionId, depth, treeId)`/`resolve`/`revoke`). B mints a token for a **bridge** session too.
- **The `ma-peers` `--mcp-config` shape** (`core/mcp-config.ts`, S5 P2) — `{"ma-peers":{"type":"http","url":"${MA_MCP_URL}/mcp","headers":{"Authorization":"Bearer ${MA_MCP_WORKER_TOKEN}"}}}` with `${VAR}` env-interpolation.
- **The identity env set** (S5 P2/P3): `CLAUDE_CODE_REMOTE_SESSION_ID`, `MA_MCP_URL`, `MA_MCP_WORKER_TOKEN`, `MA_PARENT_SESSION_ID`, `MA_MCP_SPAWN_DEPTH`; the `{parent,depth,tree_id}` persisted in `ma:runtime`; per-tree ownership + depth-at-`createSessionInternal`.
- **`resolveCaller` / per-tree drive / audit** — a bridge worker's callback authenticates + is attributed identically once it presents the token.
So B is mostly **the injection-point + handoff change**, not new identity logic.

## Load-bearing unknowns — settle in the SPIKE before planning

**U1 — callback reachability + auth (THE core unknown).** A `cloud` worker is same-host → reaches ma-api's loopback `/mcp` trivially. A `bridge` worker is the **data-plane worker** ("your container", possibly remote). Can it reach ma-api's `/mcp`? 
- **Local bridge worker** (the current E2E runs the worker locally — `rc-bridge` L63): loopback `/mcp` works like S5. **Prove this first** (the achievable target).
- **Remote bridge worker:** ma-api's `/mcp` must be reachable at a routable `MA_MCP_URL` (not loopback) with `MA_MCP_TOKEN` — S4 already supports `MA_BIND=0.0.0.0` + token + the non-loopback guard. Scope: document remote as a deployment posture; the spike targets the local worker.
- Spike: a bridge worker (local) calls `mcp__ma-peers__*` back into ma-api and it resolves as the worker's identity.

**U2 — cross-component token/url handoff.** The token is minted in **ma-api** (at the bridge session's `createSessionInternal`), but the spawn env is set in **`ccr-ingress/src/spawnWorker`** (a different component, reached via `createBridgeDriver` → the injected `engine.enqueueWork({id,sessionId})` / `sendToWorker`). B must thread `{workerToken, mcpUrl, parent, treeId, depth, cwd}` from ma-api's bridge-dispatch → the rc-bridge engine → `spawnWorker`'s `env`. Trace the composition (root pkg note: "rc-bridge → ccr-ingress; rc-bridge consumes `ccr-ingress/src/spawn.mjs`"; ma-api's `engine`/`sendToWorker` are injected at `buildServer`). Decide the carry channel (on the work item, or a side lookup keyed by sessionId). **`ccr-ingress/src/spawnWorker` already takes `cwd` + `configDir` params** — C2's cwd hook largely EXISTS; ensure ma-api's bridge dispatch passes the project `cwd` (from `env.config.cwd`, S1) + threads the new identity env.

**U3 — mesh membership for a bridge worker.** Same recipe as S5: cwd=project + a config that loads the project `.claude` (intercom) + reachable redis + same repo-anchor namespace. **The current bridge E2E worker is UN-isolated** (loads the operator `~/.claude`, which has intercom) — so it may ALREADY join the mesh once cwd=project + redis reachable, closer than S5's isolated path. Spike: a local bridge worker registers in a real intercom mesh (redis oracle, like S5 P5). Watch the S3 permissive-inherit wedge footgun (a heavy `~/.claude` can wedge a headless turn — seed a curated config if needed).

## Seams
- **`ccr-ingress/src/spawn.mjs` `spawnWorker({...,cwd,configDir})`** (~L80) — the env map (`CLAUDE_CODE_ENVIRONMENT_KIND:"bridge"`, `CLAUDE_CODE_USE_CCR_V2`, `CLAUDE_CODE_WORKER_EPOCH`, `CLAUDE_CODE_SESSION_ACCESS_TOKEN`, optional `CLAUDE_CONFIG_DIR`). B adds the S5 identity env + the `ma-peers` `--mcp-config` here (mirror `cloud-driver/session.ts`).
- **`managed-agents-api/bridge-driver/` + `routes/server.ts`** — `createBridgeDriver` dispatch (the bridge branch of `createSessionInternal`); `buildServer`'s injected `engine`/`sendToWorker` (the ma-api↔rc-bridge boundary). Mint the token at the bridge create + thread it through.
- **`rc-bridge/`** — the engine/orchestrator between ma-api and ccr-ingress (`rc-bridge → ccr-ingress`); carries the handoff.
- **`mcp/worker-tokens.ts` / `mcp/auth.ts` / `mcp/tools.ts`** (ma-api) — reused unchanged for the callback resolution + per-tree drive.

## Acceptance (mirror A7)
A `bridge` session's worker (a) carries its own id + parent, (b) calls back into ma-api `/mcp` (drives a tree sibling / spawns a sub-peer) with an unforgeable identity, (c) appears in a real intercom `list` + is reachable by `send` — all proven LIVE (billed, pre-approved) with the cross-agent redis oracle (like S5 P4/P5). `$0` tiers assert the env/config/handoff wiring with a fake worker.

## Disciplines (same as S1–S5)
spec→plan→exec + independent adversarial review at every boundary + two-sided closure (`spec-plan-exec-workflow`); **SPIKE first (settle U1/U2/U3)**; shared-worktree **pathspec-only** git; subagent-driven exec (fresh implementer + task reviewer + final review) guided by the axis (long-term-correctness, never-minimal, permissive-default, Role-4, honest-scope); **billed probes pre-approved** (2026-07-08 directive); output Chinese, no hard-wrap; Write-tool for docs (git-guard footgun). **Cross-component note:** B touches rc-bridge + ccr-ingress + ma-api — coordinate before shared files; test the lower member first (ccr-ingress → rc-bridge → ma-api, per the root pkg layering).

## On completion
**ADR-041** (A took ADR-040) records the bridge-worker-as-peer decision + the handoff + the reachability posture (and, if folded in, the skills-materialization-for-bridge extension); update `rc-bridge/README.md:63` (the note becomes "bridge workers CAN now be peers when …") + `managed-agents-api/README.md`; the [`docs/plans/2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) "Post-S5 roadmap" §8 tracks it (mark the **B** row done; C2 subsumed → note it done).
