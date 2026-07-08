# Spike design — B: rc-bridge worker as a first-class peer

**Date:** 2026-07-08 · **Module:** B (kickoff [`2026-07-08-ma-native-b-rc-bridge-peer-kickoff.md`](../../docs/plans/2026-07-08-ma-native-b-rc-bridge-peer-kickoff.md)) · **Gate:** settle U1/U2/U3 before the spec claims anything.

## The three unknowns, and which are already settled by code-reading

| # | Unknown | Status after code-reading | What the spike must still prove LIVE |
|---|---|---|---|
| **U2** | cross-component token/url handoff (ma-api → rc-bridge engine → `spawnWorker` env) | **SETTLED (code).** Both work-queue backends carry the item OPAQUELY: `engine/work-queue/memory.mjs` pushes the object; `redis.mjs` does `JSON(item)` RPUSH/LPOP. So ma-api's `enqueueWork({id,sessionId,...extra})` threads arbitrary identity fields through `claim` → `/work/poll` (`engine/work.mjs spawnFieldsFor` → `api/control-plane.mjs`) → orchestrator → `ccr-ingress/src/spawn.mjs spawnEnvFor`. Injection POINTS are clear (see Seams). | nothing — pure wiring, covered by `$0` tests in impl |
| **U1-auth** | does a bridge worker's callback resolve as ITS worker identity (unforgeable)? | **SETTLED (code).** `mcp/auth.ts resolveCaller` inspects ONLY the `Authorization: Bearer`, transport-independent; registry consulted first. A bridge worker presenting a minted token resolves as `{kind:"worker",…}` byte-identically to a cloud worker. The token arrives via the SAME mechanism (env var → `--mcp-config` `${MA_MCP_WORKER_TOKEN}` interpolation → HTTP header). | assert in the impl's live test (where the mint-wiring exists); spike uses the operator token to isolate the genuine unknown below |
| **U1-reach** | does a `--sdk-url` **data-plane** worker HONOR `--mcp-config` and REACH ma-api's loopback `/mcp`? | **UNKNOWN.** The cloud worker is a plain in-proc `--print` child; the bridge worker adds `--sdk-url` (data-plane transport). `--mcp-config` http calls go out over normal loopback (independent of the ccr-ingress session protocol), but this is unproven for a `--sdk-url` worker. | **BILLED PROBE** |
| **U3-mesh** | does a `--sdk-url` worker run **SessionStart hooks** → register in an intercom mesh? | **UNKNOWN.** Same reasoning: hooks are core CC behaviour, transport-independent in principle, but unproven for the bridge spawn shape. The current bridge E2E worker is un-isolated (loads operator `~/.claude`) — closer than S5's isolated path. | **BILLED PROBE** |

## Spike plan — ONE billed turn settles U1-reach + U3-mesh

Model: `scenarios/bridge-turn-e2e.mjs` (the full ma-api → engine → ccr-ingress → real `--sdk-url` worker composition, in one process) + `test/s5-meshjoin.live.test.ts` (curated intercom config-dir + ephemeral-redis mesh oracle).

The spike spawns ONE real bridge worker carrying BOTH:
1. a **`--mcp-config`** file with an `ma-peers` http entry pointing at ma-api's loopback `/mcp` (operator-token auth for the spike — see U1-auth row), and
2. a **curated `CLAUDE_CONFIG_DIR`** enabling intercom, with the worker cwd pinning `STORAGE_BACKEND` to an ephemeral redis.

Then drives ONE turn: *"call the ma-peers `list_sessions` tool, then reply DONE"*. Two independent oracles:
- **U1-reach oracle:** ma-api's audit/observability log records an `mcp__ma-peers__list_sessions` tool call arriving over `/mcp` (the worker reached us + honored `--mcp-config`). Ground truth = ma-api's own record, not the worker's words.
- **U3-mesh oracle:** the ephemeral-redis mesh store shows the worker's `self`/`beat`/alias records under claude's own sid (written by the SessionStart intercom hook) — read directly from redis, per [[verifying-authoritative-claims]]. SessionStart fires at the turn's start regardless of the reply.

Preconditions (all verified present 2026-07-08): approved host `claude-staging.fedstart.com` → 127.0.0.1 in `/etc/hosts`; `ccr-ingress/certs/cert.pem`; `redis-server` at `/home/linuxbrew/.linuxbrew/bin/redis-server`; `~/.claude/.credentials.json`. Gated `RC_E2E_BILL=1` (pre-approved 2026-07-08 directive). Isolation: ephemeral redis on a random port + unique intercom namespace, torn down in `finally` (redis-test-namespace discipline).

## Seams the impl will touch (confirmed by code-reading)

- **`ccr-ingress/src/spawn.mjs`** — `spawnArgsFor` (add `--mcp-config <path>` when provided) + `spawnEnvFor` (add the S5 identity env: `CLAUDE_CODE_REMOTE_SESSION_ID`, `MA_MCP_URL`, `MA_MCP_WORKER_TOKEN`, `MA_PARENT_SESSION_ID`, `MA_MCP_SPAWN_DEPTH`) + `spawnWorker` (thread `mcpConfigPath`). `cwd`/`configDir` params ALREADY exist (C2 largely done).
- **`rc-bridge/engine/work.mjs spawnFieldsFor`** + **`api/control-plane.mjs`** `/work/poll` — carry the new identity/mcp fields from the work item into the spawn descriptor.
- **`rc-bridge/broker/orchestrator.mjs`** — `spawnWorker(work.spawn)` destructure: pass the new fields through.
- **`managed-agents-api/routes/server.ts`** — the bridge branch (`envType === "bridge"`, ~L888) + `createSessionInternal`: mint a worker token for a **bridge** callback-capable session (today `callbackCapable = isCloud && …` at L822 EXCLUDES bridge — this gate must widen), build the `ma-peers` mcp-config, and put `{workerToken, mcpUrl, parent, treeId, depth, cwd}` on the `enqueueWork` item.
- **`managed-agents-api/bridge-driver/index.ts`** — `start()` currently enqueues only `{id,sessionId}`; widen the work-item shape.
- REUSED UNCHANGED: `mcp/worker-tokens.ts`, `mcp/auth.ts`, `mcp/tools.ts`, `core/mcp-config.ts` (the `ma-peers` entry + `${VAR}` interpolation).

## Acceptance the spike unblocks (mirrors kickoff)
A bridge session's worker (a) carries its own id+parent, (b) calls back into ma-api `/mcp` with an unforgeable identity, (c) appears in a real intercom `list` + is reachable by `send`. Spike proves (b)-reach + (c); the impl's live test proves (a)+(b)-worker-identity end-to-end through the real wiring.
