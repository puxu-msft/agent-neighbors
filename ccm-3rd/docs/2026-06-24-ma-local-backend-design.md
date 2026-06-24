# Design — Local managed-agents backend (`/v1/sessions` over local `claude`)

**Date:** 2026-06-24
**Status:** Approved design → spec review → implementation plan
**Base:** `ccm-3rd/`

## 1. Goal

A local HTTP server implementing the Anthropic Cloud Managed Agents `/v1/sessions` wire protocol
(beta `managed-agents-2026-04-01`) with enough fidelity that the **official Anthropic SDK**
(`client.beta.*`, with `base_url` pointed at this server) can drive **one full agent turn**. The agent
loop executes **locally**, via a persistent `claude` stream-json subprocess.

Non-goal: be Anthropic's cloud for arbitrary clients in production. This is a faithful-enough local
backend for SDK-driven sessions, kept on your machine.

## 2. Scope (this PoC)

One session, multi-turn capable, happy path. Endpoints:

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/v1/agents` | Store `{model, system, tools?}`; return `agent_…` object |
| `POST` | `/v1/environments` | Accept + store; return `env_…` (local claude *is* the sandbox; no real sandbox semantics) |
| `POST` | `/v1/sessions` | Spawn persistent `claude` child; return `session_…` object |
| `GET` | `/v1/sessions/{id}` | Return session object (status, agent ref) |
| `POST` | `/v1/sessions/{id}/events` | Accept `user.message` / `user.interrupt`; drive child |
| `GET` | `/v1/sessions/{id}/events/stream` | SSE of translated live events |
| `GET` | `/v1/sessions/{id}/events` | Paginated event history (consolidation/reconnect) |
| `POST` | `/v1/sessions/{id}/archive` | Kill child, mark archived |

**Explicitly out of scope:** multiagent threads, outcomes/rubrics, custom tools, webhooks, vaults,
memory stores, session resources (file/github mounts), deployments, the self-hosted *worker* model,
`tool_confirmation` approval policies, agent versioning beyond a single implicit version.

## 3. Architecture

```
Anthropic SDK (client.beta.sessions.*, base_url=http://localhost:PORT)
        │  HTTPS/HTTP  /v1/{agents,environments,sessions,…}
        ▼
  ccm-3rd server  (Bun.serve: router + SSE)
   ├─ store.ts      in-memory agents / envs / sessions / per-session event log
   ├─ session.ts    per-session claude child lifecycle + in-process event bus
   ├─ translate.ts  claude stream-json  ↔  MA events  (pure functions)
   ├─ sse.ts        SSE framing + heartbeat
   └─ ids.ts        prefixed id generator (agent_/env_/session_/sevt_)
        │  spawn, stdio=stream-json
        ▼
  claude --print --output-format stream-json --input-format stream-json [--model …]
```

### Component contracts

- **`ids.ts`** — `newId("agent"|"env"|"session"|"sevt") → "<prefix>_<random>"`. Pure. Random varies by
  a monotonic counter + per-process salt passed in (no `Date.now`/`Math.random` reliance in tests).
- **`translate.ts`** — two pure functions:
  - `claudeToMa(line: ClaudeStreamJson, ctx): MaEvent[]` — map one claude stream-json object to zero+
    MA events.
  - `maToClaudeStdin(event: MaInboundEvent): string` — map an inbound MA event to a stream-json line
    for the child's stdin.
  Pure + table-driven; the unit-test surface.
- **`session.ts`** — owns one child process. `send(maEvent)` writes to stdin; emits MA events on an
  `EventEmitter`/async iterator as the child produces output; tracks `status`
  (`scheduled`→`running`→`idle`/`terminated`). Buffers all emitted events into the store's per-session
  log. Handles spawn failure, crash, and SIGINT (interrupt).
- **`store.ts`** — in-memory maps; create/get for each resource; append/list events with pagination.
- **`sse.ts`** — `formatEvent(type, dataObj) → "event: …\ndata: …\n\n"`; heartbeat writer.
- **`server.ts`** — route table; parse/validate headers; marshal store objects to JSON responses;
  attach/detach SSE subscribers; standard error envelope.

## 4. Data flow (one turn)

1. `agents.create({model, system})` → `agent_…` stored.
2. `environments.create({config:{type:"cloud"}})` → `env_…` stored (decorative for local).
3. `sessions.create({agent, environment_id})` → spawn `claude` child; session `status: scheduled`,
   then ready; return `session_…`.
4. Client opens `events/stream` (SSE). Server registers a subscriber. **No replay** — only events
   emitted after this point (matches MA semantics). Heartbeats keep it alive.
5. `events.send({type:"user.message", content:[{type:"text",text}]})` → server writes
   `{type:"user",message:{role:"user",content:[…]}}` to child stdin; emits `session.status_running`.
6. Child emits stream-json; `translate.claudeToMa` maps each line:
   - `assistant` text block → `agent.message`
   - `assistant` tool_use block → `agent.tool_use`
   - tool result echo → `agent.tool_result`
   - `result` → `session.status_idle` (with `stop_reason`)
7. Each emitted MA event is assigned `sevt_…` + `processed_at`, pushed to SSE subscribers, and
   appended to the session event log (for `events.list`).
8. Further `user.message`s are queued/streamed to the same child (multi-turn).

## 5. Event mapping

**claude stream-json → MA event(s)** (`translate.claudeToMa`):

| claude line | MA event | notes |
|---|---|---|
| first activity after a user message | `session.status_running` | derived/state-edge, not a claude line per se |
| `assistant`, content text block | `agent.message` | one per text block |
| `assistant`, content `tool_use` block | `agent.tool_use` | carries tool name + input |
| `user`/tool_result line | `agent.tool_result` | local tools run inside claude |
| `result` (`subtype: success`) | `session.status_idle` | `stop_reason.type: "end_turn"` |
| `result` (error) / non-zero exit / stderr | `session.error` → `session.status_terminated` | |
| `system`(init/hook) | — | structural; ignored (logged at debug) |
| thinking block (if present) | `agent.thinking` | optional |

**MA inbound event → claude stdin** (`translate.maToClaudeStdin`):

| MA event | action |
|---|---|
| `user.message` | write `{type:"user",message:{role:"user",content:[…]}}` to stdin |
| `user.interrupt` | SIGINT the child; force `session.status_idle` (stop_reason `interrupted`) |

The exact claude stream-json field names are pinned against captured fixtures
(`refs/.../tools/cli-proxy.out.jsonl`) and one live local drive during implementation.

## 6. Wire details

- **SSE framing:** `event: <ma-type>\ndata: <json>\n\n`; periodic `: heartbeat\n\n`; response
  `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`. The `data`
  JSON also carries the MA `type` field (the SDK keys off `data.type`; the `event:` line mirrors it).
- **Object shapes:** start from the request/response shapes in
  `refs/.../managed-agents-docs/MA-endpoint-reference.md` and `MA-events-steering.md`; pin exact
  required fields against the SDK during implementation. Minimum: each object carries its `id`,
  `type`, `created_at`; sessions carry `status` + `agent`; events carry `id`, `type`, `processed_at`.
- **IDs:** prefixes `agent_`, `env_`, `session_`, `sevt_` (confirmed from binary strings).
- **Auth:** local PoC accepts any `x-api-key`; accepts `anthropic-beta: managed-agents-2026-04-01`
  and `anthropic-version`. No real auth (documented limitation).
- **Error envelope:** `{ "type":"error", "error":{"type","message"}, "request_id":"req_…" }`; unknown
  session → 404 `not_found_error`; malformed → 400 `invalid_request_error`.

## 7. Error handling

| Condition | Response |
|---|---|
| Spawn failure at session create | 500 `api_error`; no session created |
| Unknown session id | 404 `not_found_error` |
| Child crash mid-run | emit `session.error` + `session.status_terminated`; mark session dead |
| SSE subscriber disconnects | unregister; keep child + other subscribers alive |
| Child stdin backpressure | queue inbound messages (MA permits queueing) |
| Send to archived/terminated session | 409 `invalid_request_error` |

## 8. Testing (TDD, independent oracle)

- **Unit — `translate.test.ts`:** feed real captured claude stream-json lines
  (`refs/.../tools/cli-proxy.out.jsonl`) into `claudeToMa`; assert the MA event sequence
  (`status_running → agent.message → status_idle`). Oracle = documented MA vocab + real captured
  output — **not** self-referential.
- **E2E — `turn.e2e.test.ts`:** start the server on an ephemeral port; drive a full turn with **raw
  HTTP `fetch`** (independent of the server's own code path): create agent → create session → open SSE
  → send `user.message` → assert the SSE event order and a non-empty `agent.message`. Use a tiny/echo
  agent config and a fast model to keep it cheap.
- **SDK variant (if available):** if a local official SDK exposes `beta.sessions`, add a variant that
  drives the same turn through `client.beta.sessions.*` with `base_url` → server, as the highest-
  fidelity oracle. If not released yet, the raw-HTTP E2E stands and the SDK variant is deferred.

## 9. Risks / open items (pin during implementation)

1. **SDK release lag** — a released `anthropic` SDK may not yet expose `beta.sessions` (the beta is
   `2026-04-01`). Mitigation: raw-HTTP test client is the same wire; SDK variant optional. Surface
   early in the plan's first step.
2. **Exact response shapes the SDK validates** — doc shapes are the start; pin against the SDK/fixtures.
3. **claude stream-json schema drift** — field names for `assistant`/`tool_use`/`result` pinned
   against captured fixtures + one live drive; re-verify against the installed `claude` version.
4. **Model/cost in E2E** — use the cheapest model + a trivial prompt; mark the live E2E so it can be
   skipped in constrained runs.

## 10. Runtime

Bun + TypeScript. `Bun.serve` for HTTP/SSE; `Bun.spawn` for the child. Node fallback possible but not
targeted. No web framework — a small hand-rolled router (≤ the endpoint table above).
