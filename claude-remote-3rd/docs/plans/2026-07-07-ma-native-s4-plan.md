# Plan S4 — HTTP MCP server face for ma-api
# 计划 S4 —— ma-api 的 HTTP MCP server 面

**Status:** Draft for review · **Implements:** spec [`../specs/2026-07-05-ma-native-http-mcp-face.md`](../specs/2026-07-05-ma-native-http-mcp-face.md) (Draft→Accepted on completion) · **Depends on:** S1 (cwd/spawn-mode), S3 (config passthrough), S2 (durable `send_and_wait`) — all Accepted & on `main` · **Blocks:** S5 · **ADR on completion:** ADR-038 · **Precedent:** [ADR-034](../decisions/2026-07-04-codex-mcp-face.md) codex-broker MCP face (topology INVERTED — see §2) · **Convention:** bilingual, English first.

> **Judging axis for every implementer/reviewer subagent (non-negotiable):** long-term-correctness over ROI · never a minimal subset — fully wire native support · permissive-by-default, restriction opt-in · Role-4 wire fidelity (SDK `.d.ts`, non-SDK data only inside `metadata["ma:runtime"]` as a JSON string, never new top-level fields, never touch `SessionStatus`). Behavior-first tests with an **independent** MCP client oracle; verify wire against the MCP spec / sdk `.d.ts`, never self-consistent encode↔decode.

---

## 0. H3 transport spike — SETTLED (pre-plan, done) / H3 传输 spike —— 已定论

The one load-bearing unknown is resolved. **Option (a): `WebStandardStreamableHTTPServerTransport` is a drop-in for ma-api's Bun `fetch`-handler.** Proof + full write-up: [`../../exp/ma-s4-h3-spike/`](../../exp/ma-s4-h3-spike/) (committed `5d2a76c`). An independent sdk `Client` completed `initialize` + `tools/list` + `tools/call` against a Bun-hosted `/mcp` in **stateful multi-session** mode (A6t PASS, $0). No hand-rolled JSON-RPC framing, no Node-compat shim. sdk `1.29.0` + `zod 4.4.3` resolve by node_modules walk-up (codex precedent) — the plan declares them in ma-api's `package.json` for honest provenance.

H3 是唯一承重未知,已解决:**选项 (a)**,`WebStandardStreamableHTTPServerTransport` 对 Bun fetch-handler 是 drop-in。证据见 spike 目录(已提交)。独立 sdk Client 在 **stateful 多会话** 模式下过完 `initialize`+`tools/list`+`tools/call`(A6t PASS,$0)。无手写 framing、无 Node-compat shim。

---

## 1. One-line goal & acceptance / 一句话目标与验收

**Goal.** Co-mount a Streamable-HTTP MCP server at `/mcp` inside ma-api's existing Bun server, exposing the session lifecycle as MCP tools (`spawn_peer` / `send` / `send_and_wait` / `tail_events` / `interrupt` / `list_sessions` / `archive` / `create_agent` / `create_environment`), so **any MCP client — including a spawned worker — can programmatically create and drive a same-project peer**, with auth + a spawn quota because the topology is shared/multi-client/remote/authenticated.

**Acceptance (from spec §6, verbatim mapping):** A6 (full peer turn through `/mcp`), A6c (`cwd`→project, else permissive default), A6s (`send_and_wait` durable over an idle gap via S2 reawaken), A6a (auth: loopback works tokenless, wrong token rejected), A6q (per-client spawn quota rejects beyond-budget spawns), A6t (independent-client handshake — **already proven** by the spike), Non-regression (`/v1/*` + SDK fidelity untouched, `/mcp` purely additive).

---

## 2. Architecture — direct-drive the engine, additive `/mcp` module / 架构

Mirror codex-broker's clean `src/mcp/` axis, adapted to the **inverted topology**. New module **`managed-agents-api/mcp/`**:

| File | Role |
|---|---|
| `mcp/tools.ts` | **Transport-free** tool descriptors `{ name, description, params, handler }` bound to an *engine facade* (in-process fns). `$0`-testable WITHOUT the sdk (codex `tools.mjs` precedent). Handlers translate engine results → MCP `{content:[{type:"text",text}]}` and surface failures LOUDLY as text (never swallow, never hang). |
| `mcp/server.ts` | Maps each descriptor's `params` → a `zod` `inputSchema` and `registerTool`s it into an `McpServer`; owns the `WebStandardStreamableHTTPServerTransport` (stateful) + the `Map<mcpSessionId, {transport,server,ctx}>`; exports `handleMcpRequest(req)` returning a `Response`. |
| `mcp/auth.ts` | `MA_MCP_TOKEN` gate (A6a) — checked BEFORE the transport. |
| `mcp/quota.ts` | Per-client (per-`mcpSessionId`) concurrent-live spawn budget + per-tree depth scaffolding (A6q). |
| `mcp/engine-facade.ts` | The seam: thin fns `createSessionInternal`, `sendTurn`, `awaitIdleText`, `tailEvents`, `interruptSession`, `listSessions`, `archiveSession`, `createAgentInternal`, `createEnvInternal` — each a direct in-process call into the SAME `store`/`live`/`emit`/`spawnCloudWorker` machinery the `/v1/*` routes use. **Zero new execution path** (spec §3). |

**Co-mount seam.** In `routes/server.ts` `route(req)`, add — **before** the `/v1/*` branches — `if (p === "/mcp") return handleMcp(req)`. `handleMcp` is built inside `buildServer` so it closes over `store`/`live`/`emit`/`spawnCloudWorker` and the engine-facade fns. **Refactor (called out, not hidden):** the current `POST /v1/sessions` body (L692–828) is a large inline block; extract `createSessionInternal(body)` so BOTH the `/v1/sessions` route and `spawn_peer` call it — no duplication, byte-equivalent `/v1` behavior (non-regression). Same for the agent/env create bodies.

**Why direct-drive, not a loopback `fetch` to `/v1/*`:** ADR-034's ratified lesson — drive the engine directly, mint your own ids, no self-HTTP indirection. Bun loopback `fetch` also has the SSE-priming quirk (`server.ts:874` comment) that direct calls sidestep.

---

## 3. Tool surface (final) / 工具面(最终)

All params via `zod`. `session_id` is the ma-api session id (the `spawn_peer` return), distinct from the transport's `mcp-session-id` (the client handle).

| Tool | Params | Engine facade | Notes |
|---|---|---|---|
| **`spawn_peer`** | `cwd?`, `spawn_mode?`, `model?`, `system_prompt?`, `mcp_servers?`, `allowed_tools?`, `config?`, `prompt?` | mint agent+env+session, permissive S3-inherit defaults | **headline.** Convenience: auto-mints a throwaway agent + environment (permissive), returns `session_id`. `cwd` default = server cwd (a worker passes its own — S5). Optional `prompt` = spawn **and** `send_and_wait` the first turn in one call. Subject to the A6q quota. |
| **`send`** | `session_id`, `text` | `sendTurn` (async) | inject one `user.message`; returns ack (`{queued}`). Non-blocking. |
| **`send_and_wait`** | `session_id`, `text`, `timeout_ms?` | `sendTurn` + `awaitIdleText` | **primary.** inject, await `session.status_idle`, return the completed-turn assistant text. Durable over a long gap: the `POST events` path reawakens a hibernated session (S2) rather than 404. On timeout → return accumulated partial + an explicit `[timeout]` note (never a silent empty). |
| **`tail_events`** | `session_id`, `after_seq?`, `limit?` | `tailEvents` = `store.listEvents` by seq cursor | poll-style drain (codex precedent, `$0`-testable) reusing the persisted event log; returns `{events, last_seq}`. Server→client SSE push over the stateful transport is a scoped follow-up, not S4-blocking. |
| **`interrupt`** | `session_id` | `interruptSession` | `child.kill(SIGINT)` (`cloud-driver/session.ts:96`); session stays usable. |
| **`list_sessions`** | `status?`, `limit?`, `page?` | `listSessions` | lifecycle mgmt. |
| **`archive`** | `session_id` | `archiveSession` | archive/terminate a peer. |
| **`create_agent`** / **`create_environment`** | passthrough of model/system/mcp_servers/tools · config `{type,cwd,spawn_mode,config_dir}` | `createAgentInternal` / `createEnvInternal` | advanced escape hatch for callers wanting explicit pre-creation instead of `spawn_peer`'s convenience mint. |

**`spawn_peer` convenience decision (open-Q resolved → convenience mint):** auto-mint permissive defaults + explicit override, NOT require pre-created agent/env. Rationale: the spec's headline is "one worker call births a same-project peer" — requiring pre-creation defeats it. Advanced callers keep `create_agent`/`create_environment` as the explicit path.

---

## 4. Auth (A6a) / 鉴权

`mcp/auth.ts`: if `MA_MCP_TOKEN` is set, `/mcp` requires `Authorization: Bearer <token>`; a missing/wrong token → **401** returned from the `/mcp` branch **before** `transport.handleRequest` (constant-time compare). If unset → allowed (the `MA_BIND=127.0.0.1` loopback perimeter, S0 §6, is the boundary). A worker calling back gets the token injected at spawn (S5). README gains an `MA_MCP_TOKEN` row.

---

## 5. Spawn quota (A6q) — bounds the recursive fork-bomb / spawn 配额

A6q is an **acceptance criterion, not an open question** — S5 A7p (recursive `spawn_peer`) depends on it. Split so S4 delivers a testable cap NOW while laying the per-tree seam S5 completes:

- **Per-client concurrent-live cap (S4, fully enforced + tested):** each MCP client (`mcpSessionId`) may hold at most `MA_MCP_SPAWN_QUOTA` (default **8**) concurrent live peers it spawned. `mcp/quota.ts` tracks `spawned: Map<mcpSessionId, Set<sessionId>>`; `spawn_peer` rejects with a LOUD MCP error when the client is at cap; `archive`/terminal transitions free a slot. This alone bounds a single client's blast radius and is $0-testable (spawn N+1 → the last is rejected).
- **Per-tree depth scaffolding (S4 lays it, S5 completes):** `spawn_peer` injects `MA_MCP_SPAWN_DEPTH` into each spawned worker's env and rejects beyond `MA_MCP_MAX_DEPTH` (default **3**). A worker calling back (S5) forwards its depth; S4 external clients start at depth 0. The enforcement point + env injection land in S4 (so S5 only wires the callback), and the global `maxSessions=1000` cap (`server.ts:353`) remains the absolute backstop. **Explicitly recorded:** full parent→child budget derivation across the callback completes in S5 — S4's obligation is the per-client cap (A6q proper) + the depth hook.

---

## 6. `send_and_wait` internals (A6/A6s) / 内部机制

`awaitIdleText(sessionId, sinceSeq, timeout_ms)`: subscribe to the session's in-process `subscribers` Set (the same the SSE stream uses), collect assistant-text events emitted after `sinceSeq`, resolve when a `session.status_idle` arrives; concatenate the assistant text. **The exact assistant-text event shape is read from ACTUAL emitted events (an independent oracle — a real fake-claude turn's event log), never assumed** ([[verifying-authoritative-claims]]). Durability (A6s): the `send` routes through the existing `POST events` reawaken guard (`server.ts:950`), so a hibernated peer revives (S2) before the await. Timeout returns partial + `[timeout]` (never-swallow).

---

## 7. Phased implementation (TDD, subagent-driven, pathspec commits) / 分阶段实施

Each phase: a fresh implementer subagent (TDD — test first) + a task reviewer (spec-compliance + code-quality), pathspec commit on green, then the next. Guide every subagent with the §0 judging axis. `bun test` in `managed-agents-api/` must stay green at each phase.

- **P1 — transport + wiring skeleton.** `mcp/server.ts` (stateful transport + session map), `mcp/tools.ts` with `list_sessions` only, co-mount `/mcp` in `route()`, declare sdk+zod in `package.json`. **Test:** promote the spike into a `$0` selfcheck tier — independent client does `initialize`+`tools/list`+`tools/call(list_sessions)` against the real `buildServer` over Bun (A6t as a committed test).
- **P2 — engine facade + `create_agent`/`create_environment`/`spawn_peer` (fake-claude).** Extract `createSessionInternal` (non-regression: `/v1/sessions` still green), add the convenience mint. **Test:** `$0` fake-claude — `spawn_peer` returns an id, a session actually spawns (A6, spawn half).
- **P3 — `send` / `send_and_wait` / `tail_events` / `interrupt` (fake-claude).** `awaitIdleText`, seq-cursor `tail_events`. **Test:** `$0` — `spawn_peer` → `send_and_wait "say X"` → assistant text contains X via the **independent MCP client oracle** (A6 full wiring); `tail_events` drains; `interrupt` stops.
- **P4 — auth (A6a) + quota (A6q).** `mcp/auth.ts`, `mcp/quota.ts`, depth injection. **Test:** `$0` — tokenless-loopback works; wrong token → 401; N+1 spawn → rejected; A6c cwd→env config.
- **P5 — gated `CCM_LIVE` E2E (real peer turn, ON USER APPROVAL only).** `scenarios/e2e-mcp-face.mjs` gated behind `CCM_LIVE`: independent client → `spawn_peer` → `send_and_wait "say MAGENTA-<n>"` → assert real assistant text (oracle = a real turn completing, A6/A6s end-to-end). **Billed — ask the user before running** (codex-broker E2E precedent: `$0` tiers prove wiring, one gated E2E proves the real turn).

---

## 8. Test strategy / 测试策略

Behavior-first with an **independent MCP client** (sdk `Client` + `StreamableHTTPClientTransport`, NOT ma-api's own caller) as oracle. `$0` fake-claude tiers (P1–P4) prove tool wiring with no billing; the gated `CCM_LIVE` E2E (P5) proves a real peer turn. Wire correctness verified against the MCP spec / sdk `.d.ts`, not self-consistent encode↔decode ([[intercom-test-discipline]], [[verifying-authoritative-claims]]). Non-regression: the full existing `bun test` suite (225 tests) stays green — `/v1/*` untouched.

---

## 9. Living-doc + ADR on completion / 完成时活文档与 ADR

- [`managed-agents-api/README.md`](../../managed-agents-api/README.md): new `/mcp` face section + tool table + `MA_MCP_TOKEN` / `MA_MCP_SPAWN_QUOTA` / `MA_MCP_MAX_DEPTH` env rows.
- [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md): ma-api gains a **fifth face** (paralleling codex-broker's four faces).
- **ADR-038**: records co-mount + Streamable-HTTP (WebStandard-over-Bun) + direct-drive-the-engine + the inverted-topology auth/quota, cross-referencing ADR-034. Flip spec S4 Draft→Accepted with the ADR (spec-owner sign-off, per the ADR-034 pattern).
- S4 spec §9 living-doc touch honored; S5 kickoff/handover updated to note S4 done.

---

## 10. Open questions — resolved in this plan / 待定项处置

| Spec §8 open-Q | Resolution |
|---|---|
| Streamable-HTTP vs SSE-only | **Streamable-HTTP** (WebStandard transport). Matches what a `claude --mcp-config {type:"http"}` worker speaks (billed-probe fact #6). |
| sync `send_and_wait` vs async subscribe | **Both**, `send_and_wait` primary; `send` (async) + `tail_events` (drain) cover the async path. |
| `spawn_peer` auto-mint vs pre-created | **Auto-mint permissive defaults + explicit override** (§3). `create_agent`/`create_environment` remain the explicit escape hatch. |
| spawn quota policy/granularity | **Per-client concurrent-live cap (S4, enforced) + per-tree depth scaffolding (S5 completes)** (§5). |
| Registration (`.mcp.json` + marketplace packaging) | In-tree `.mcp.json` snippet in S4; marketplace-plugin packaging scoped separately (codex deferred-then-shipped path) — **not S4-blocking**. |

**Not adopted (recorded):** (a) hand-rolled JSON-RPC framing / Node-compat shim — the spike proved the WebStandard transport works, so (b)/(c) are dead complexity. (b) loopback `fetch` into `/v1/*` from tools — rejected for the ADR-034 direct-drive reason + Bun SSE-priming quirk. (c) a per-handle ring buffer for `tail_events` — the persisted event log + seq cursor already gives durable replay; a parallel ring buffer would be redundant state.
