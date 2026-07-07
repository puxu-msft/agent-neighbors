# Spec S4 — HTTP MCP server face for ma-api
# 规格 S4 —— ma-api 的 HTTP MCP server 面

**Status:** **Accepted ✓ implemented** (flipped from Draft with [ADR-038](../decisions/2026-07-07-ma-native-s4-http-mcp-face.md); plan [`../plans/2026-07-07-ma-native-s4-plan.md`](../plans/2026-07-07-ma-native-s4-plan.md) rev-3; implemented `6c18c6a..b21100a`, billed live E2E passed, suite green) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S1 (cwd/spawn-mode for `spawn_peer`), S3 (config passthrough), benefits from S2 (durable `send_and_wait`) · **Blocks:** S5 · **Decision:** [ADR-038](../decisions/2026-07-07-ma-native-s4-http-mcp-face.md) · **Convention:** bilingual, English first.

## 1. Goal / 目标

**One line.** Give ma-api a **co-mounted Streamable-HTTP MCP server** at `/mcp` that exposes the agent/session lifecycle as MCP tools (`spawn_peer` / `send` / `send_and_wait` / `tail_events` / `interrupt` / `list_sessions` / …), so **any MCP client — including a spawned worker — can programmatically create and drive a peer** without an external operator/SDK client.

**一句话。** 给 ma-api 一张 **co-mount 的 Streamable-HTTP MCP server**(挂 `/mcp`),把 agent/session 生命周期暴露为 MCP 工具(`spawn_peer` / `send` / `send_and_wait` / `tail_events` / `interrupt` / `list_sessions` / …),让**任意 MCP client——包括被 spawn 的 worker——能程序化创建并驱动 peer**,无需外部 operator/SDK client。

This is the user's Q5 "为 ma-api 设计 http mcp server" and the keystone that turns "外部 client 驱动" into "a running Claude self-serves". It rides on the S3 http-MCP substrate (A4h).

这是用户 Q5「为 ma-api 设计 http mcp server」,也是把「外部 client 驱动」变成「运行中的 Claude 自助」的拱心石。它骑在 S3 的 http-MCP 底座(A4h)上。

## 2. Precedent to align with / 需对齐的先例

codex-broker already shipped an **MCP-server face** ([ADR-034](../decisions/2026-07-04-codex-mcp-face.md), spec [`2026-07-04-codex-mcp-subagent-face.md`](2026-07-04-codex-mcp-subagent-face.md)): `@modelcontextprotocol/sdk` + `zod`, a `codex_start/send/poll/answer/interrupt/stop` tool set, a per-handle **direct-drive** of the executor (mirroring MA's `codex-driver`, ADR-029), a bounded per-handle ring buffer drained by `poll`, and registration via `.mcp.json`. **S4 reuses the tool-shape and direct-drive lesson, but the topology is INVERTED and that inversion is load-bearing:** ADR-034's codex face is a **per-session, single-in-process-client, stdio** server — its rationale (b) explicitly rests on "ONE in-process client", which is *why* it needs no auth and no multi-route. S4 is a **shared, multi-client, remote, authenticated** server. So S4 keeps the direct-drive-the-engine pattern but **cannot** inherit codex's no-auth/single-client simplifications — `MA_MCP_TOKEN` (§5), per-client session scoping, and the quota (A6q) exist precisely because the topology flipped.

codex-broker 已交付一张 **MCP-server 面**([ADR-034](../decisions/2026-07-04-codex-mcp-face.md)):`@modelcontextprotocol/sdk` + `zod`、`codex_start/send/poll/answer/interrupt/stop` 工具集、per-handle **直驱**执行器、`poll` 抽干的有界环形缓冲、经 `.mcp.json` 注册。**S4 复用工具形态与直驱教训,但拓扑是反转的、且此反转承重:** ADR-034 codex 面是**每会话、单进程内客户端、stdio** server——其理由 (b) 明确建立在「ONE in-process client」上,这正是它无需 auth/多路由的原因。S4 是**共享、多客户端、远程、需鉴权**的 server。故 S4 保留直驱引擎模式,但**不能**继承 codex 的 no-auth/单客户端简化——`MA_MCP_TOKEN`(§5)、逐客户端 session 作用域、配额(A6q)之所以存在,正因拓扑翻转。

## 3. Current state (traced) / 现状(已溯源)

- ma-api's server dispatches by URL path in one Bun handler ([`routes/server.ts`](../../managed-agents-api/routes/server.ts) `buildServer`, path-matching from L327+); adding a `/mcp` branch reuses the existing `store` / `live` / `emit` / dispatch with **zero new execution path**.
- The `/v1/*` lifecycle already exists: create agent/env/session, `POST events` (drive), SSE `events/stream` (observe), archive. S4 wraps these as MCP tools, not new mechanics.
- codex already has the MCP face precedent; ma-api has **none** yet.

## 4. Tool surface (draft) / 工具面(草案)

Direct mapping to existing routes; final names/params at plan time.

直接映射既有路由;名称/参数在 plan 定。

| Tool | Maps to | Notes |
|---|---|---|
| `list_agents` / `create_agent` | `GET/POST /v1/agents` | model/system/mcp_servers passthrough (S3) |
| `create_environment` | `POST /v1/environments` | carries `config.{type,cwd,spawn_mode,config_dir}` (S1/S3) |
| `spawn_peer` | `POST /v1/sessions` (+ implicit agent/env convenience) | **the headline**: mint/return a session id; optional `cwd` (default = caller's project), `spawn_mode`, `config`. Defaults permissive (S3). |
| `send` | `POST /v1/sessions/{id}/events` | inject one user turn; async |
| `send_and_wait` | `POST events` + await `status_idle` | **synchronous** convenience: returns the assistant text; needs S2 reawaken to be durable over long gaps |
| `tail_events` / subscribe | `GET events/stream` | over MCP SSE / streaming channel; or `poll`-style ring-buffer drain (codex precedent) |
| `interrupt` | interrupt event | `child.kill(SIGINT)` path ([`cloud-driver/session.ts:96`](../../managed-agents-api/cloud-driver/session.ts#L96)) |
| `list_sessions` / `archive` | `GET /v1/sessions`, `POST archive` | lifecycle mgmt |

`spawn_peer` convenience: default toolset, `cwd = caller's project`, config inherited from server (S3 permissive). One call from a worker should suffice to birth a same-project peer.

`spawn_peer` 便捷:默认 toolset、`cwd = 调用方项目`、config 继承 server(S3 宽松)。worker 一次调用就应能诞生一个同项目 peer。

## 5. Transport & mount / 传输与挂载

- **Streamable-HTTP** (single `/mcp` endpoint: POST up, optional SSE stream down) — the MCP standard for remote clients. **Co-mounted** into the existing Bun server (a `/mcp` path branch in `buildServer`), reusing store/live/emit. "Co-mount" means *reusing the engine*, not "trivial" — see the feasibility risk below.
- **⚠ Transport feasibility (H3, must verify in plan, not assumed):** ma-api serves via a **Bun `fetch`-handler** ([`main.ts:64`](../../managed-agents-api/main.ts#L64) `Bun.serve({fetch: app.fetch})`), whereas `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport` is built around Node `http.IncomingMessage`/`ServerResponse`. Wiring the sdk transport into a Bun `Request→Response` branch is **not a drop-in** — plan must choose: (a) a Bun-compatible adapter bridging `Request`/`Response` ↔ the sdk transport, (b) a hand-rolled Streamable-HTTP handler speaking the MCP JSON-RPC framing directly against `Request`/`Response` (no sdk server transport), or (c) run the MCP server on a Node-compat shim. This is a **plan-time feasibility spike**, owned by S4, before committing to the sdk transport. The tool/handler *logic* is engine-reuse; the *transport plumbing* is the risk.
- **Auth**: ma-api's header-only model + optional `MA_MCP_TOKEN`; default behind the `MA_BIND=127.0.0.1` loopback perimeter (S0 §6). A worker calling back gets the token injected at spawn (S5).
- **Deps**: `@modelcontextprotocol/sdk` + `zod`, resolved from workspace `node_modules` (the codex-broker precedent — repo-local Bun module, no ensure-deps shim in-tree).

## 6. Acceptance criteria / 验收标准

- **A6.** A `/mcp` Streamable-HTTP endpoint exposes `spawn_peer` / `send` / `send_and_wait` / `tail_events`; an MCP client (raw JSON-RPC or the sdk) drives a **full peer turn** through it: `spawn_peer` → `send_and_wait "say X"` → returns assistant text containing X. (maps S0 A6)
- **A6c.** `spawn_peer` with `cwd` = a target project → the peer's worker lands there (leans on S1 A2); with no cwd → permissive default.
- **A6s.** `send_and_wait` returns the completed-turn assistant text synchronously; over a long idle gap it still works because the session reawakens (S2 A3) rather than 404s.
- **A6a.** Auth: without `MA_MCP_TOKEN` (loopback) it works; with the token set, a missing/wrong token is rejected.
- **A6q.** **Per-client/per-tree spawn quota is enforced** (not merely the global `maxSessions=1000` cap at [`routes/server.ts:353`](../../managed-agents-api/routes/server.ts#L353)): a client that calls `spawn_peer` beyond its budget is rejected, so recursive `spawn_peer` fan-out (S5 A7p) cannot fork-bomb the host. This is an acceptance criterion, not an open question — S5 A7p depends on it.
- **A6t.** Transport feasibility (H3) is settled: an **independent** MCP client (sdk or raw JSON-RPC) completes an `initialize` + `tools/list` + `tools/call` handshake against the Bun-hosted `/mcp` endpoint. If the sdk transport can't bind to Bun, the chosen alternative (hand-rolled framing) passes the same handshake.
- **Non-regression.** The `/v1/*` surface and its SDK fidelity are untouched (S0 non-goal 2); `/mcp` is purely additive.

## 7. Test strategy / 测试策略

Behavior-first ([[intercom-test-discipline]], [[verifying-authoritative-claims]]): drive the `/mcp` face with an **independent MCP client** (the sdk or a raw JSON-RPC oracle, not ma-api's own caller) — `spawn_peer` then `send_and_wait`, assert the returned assistant text — the oracle is a real turn completing, not ma-api echoing. A `$0` fake-claude tier proves tool wiring (list/call/spawn/send/drain) with no billing; a gated (`CCM_LIVE`) E2E proves a real peer turn end-to-end. Follow the codex-broker tiering precedent (selfcheck tiers + one gated E2E). Verify wire correctness against the MCP spec / sdk `.d.ts`, **not** only ma-api's self-consistent encode↔decode.

行为优先([[intercom-test-discipline]]、[[verifying-authoritative-claims]]):用**独立 MCP client**(sdk 或裸 JSON-RPC oracle,非 ma-api 自家 caller)驱动 `/mcp` 面——`spawn_peer` 再 `send_and_wait`、断言返回的助手文本——oracle 是真回合完成,不是 ma-api 回显。`$0` fake-claude tier 验工具接线(list/call/spawn/send/drain)零计费;gated(`CCM_LIVE`)E2E 验真 peer 回合端到端。沿用 codex-broker 分层先例(selfcheck tiers + 一个 gated E2E)。wire 正确性对 MCP spec / sdk `.d.ts` 验,**不**只用自家自洽 encode↔decode。

## 8. Open questions (for plan) / 待定(留给 plan)

- Streamable-HTTP vs plain SSE-only: Streamable-HTTP is the current standard; confirm the sdk transport used matches what a spawned `claude --mcp-config` worker will speak as a client (S5's callback).
- Synchronous `send_and_wait` vs async subscribe-only: ship both, or `send_and_wait` first (most ergonomic for a worker driving a peer)? Leaning both, `send_and_wait` primary.
- Does `spawn_peer` auto-create a throwaway agent/env, or require them pre-created? Leaning a convenience path that mints defaults (permissive), with explicit override.
- Per-worker spawn quota **policy/granularity** (the quota itself is settled — A6q makes it an acceptance criterion; this open-Q is only *how* to shape it): per-client vs per-tree budget, the numeric default, and how a sub-peer's budget derives from its parent's. Bounds recursive `spawn_peer` fan-out beyond the global `maxSessions` cap ([`routes/server.ts:353`](../../managed-agents-api/routes/server.ts#L353)).
- Registration: an in-tree `.mcp.json` snippet (codex precedent) + later a marketplace-plugin packaging (the deferred-then-shipped codex path) — scope the packaging separately.

## 9. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) (new `/mcp` face + `MA_MCP_TOKEN` row) + [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) (ma-api gains a fifth face, paralleling codex-broker's four faces). New ADR records the co-mount + Streamable-HTTP + direct-drive-the-engine decisions, cross-referencing [ADR-034](../decisions/2026-07-04-codex-mcp-face.md).
