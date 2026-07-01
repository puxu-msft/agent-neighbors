# Design — Local managed-agents backend (`/v1/sessions` over local `claude`)

**Date:** 2026-06-24
**Status:** Approved design → spec review → implementation plan
**Base:** `claude-remote-3rd/sessions/`

## 1. Goal

A local HTTP server implementing the Anthropic Cloud Managed Agents `/v1/sessions` wire protocol (beta `managed-agents-2026-04-01`) with enough fidelity that the **official Anthropic SDK** (`client.beta.*`, with `base_url` pointed at this server) can drive **one full agent turn**. The agent loop executes **locally**, via a persistent `claude` stream-json subprocess.

Non-goal: be Anthropic's cloud for arbitrary clients in production. This is a faithful-enough local
backend for SDK-driven sessions, kept on your machine.

## 2. Scope (this PoC)

One session, multi-turn capable, happy path. Endpoints:

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/v1/agents` | Require `name` + `model`; store `{name, model, system?, tools?}`; return `agent_…` object **with `version`** |
| `GET` | `/v1/agents/{id}` | Return agent object (SDK may GET to resolve "latest version" on string-shorthand session create) |
| `POST` | `/v1/environments` | Accept + store; return `env_…` (local claude *is* the sandbox; no real sandbox semantics) |
| `GET` | `/v1/environments/{id}` | Return environment object (SDK may retrieve after create) |
| `POST` | `/v1/sessions` | Require `agent` + `environment_id` (400 if absent); spawn persistent `claude` child; return `session_…` object |
| `GET` | `/v1/sessions/{id}` | Return full session object |
| `POST` | `/v1/sessions/{id}/events` | Accept `user.message` / `interrupt` (and `user.interrupt`); drive child; echo the inbound event onto the stream |
| `GET` | `/v1/sessions/{id}/events/stream` | SSE of translated live events |
| `GET` | `/v1/sessions/{id}/events` | Paginated event history (consolidation/reconnect) |
| `POST` | `/v1/sessions/{id}/archive` | Kill child, mark archived |

The two GET-agent/GET-environment routes are cheap stubs that return the stored object; they hedge against the SDK resolving an agent version or retrieving a resource before the first turn (the review flagged these as a feasibility risk if missing).

**Explicitly out of scope:** multiagent threads, outcomes/rubrics, webhooks, vaults, memory stores, session resources (file/github mounts), deployments, the self-hosted *worker* model, `system.message` mid-session prompt updates, `DELETE` of sessions, agent versioning beyond a single implicit `version`. Unrecognized inbound event types →400 `invalid_request_error` (don't silently drop).

> **Update (2026-06-30, Form C):** `tool_confirmation` approval policies and custom (client-implemented) tools are **no longer out of scope — both are now implemented** to support the MA-backed ACP adapter (Form C). The `can_use_tool` control wire is surfaced as `requires_action`/`user.tool_confirmation`, and client custom tools ride a control-channel sdk MCP server (`mcp_set_servers` → `agent.custom_tool_use`/`user.custom_tool_result`). Enabling argv: `--permission-prompt-tool stdio` (in `core/argv.ts`, proven by `scenarios/control-wire-gate.mjs`). See the requires_action state machine in `cloud-driver/session.ts`.

## 3. Architecture

```
Anthropic SDK (client.beta.sessions.*, base_url=http://localhost:PORT)
        │  HTTPS/HTTP  /v1/{agents,environments,sessions,…}
        ▼
  server  (Bun.serve: router + SSE)
   ├─ store.ts      in-memory agents / envs / sessions / per-session event log
   ├─ session.ts    per-session claude child lifecycle + in-process event bus
   ├─ translate.ts  claude stream-json  ↔  MA events  (pure functions)
   ├─ sse.ts        SSE framing + heartbeat
   └─ ids.ts        prefixed id generator (agent_/env_/session_/sevt_)
        │  spawn, stdio=stream-json
        ▼
  claude --print --verbose --output-format stream-json --input-format stream-json [--model …]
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
  `EventEmitter`/async iterator as the child produces output; tracks `status` — the MA enum is
  exactly `running | idle | rescheduling | terminated` (there is **no** `scheduled`). Post-create the
  session is `idle` (awaiting first `user.message`); a sent message → `running`; child `result` →
  `idle`; crash → `terminated`. Buffers all emitted events into the store's per-session log. Handles
  spawn failure, crash, and SIGINT (interrupt).
- **`store.ts`** — in-memory maps; create/get for each resource; append/list events with pagination.
- **`sse.ts`** — `formatEvent(type, dataObj) → "event: …\ndata: …\n\n"`; heartbeat writer.
- **`server.ts`** — route table; parse/validate headers; marshal store objects to JSON responses;
  attach/detach SSE subscribers; standard error envelope.

## 4. Data flow (one turn)

1. `agents.create({name, model, system})` → `agent_…` stored (with a `version`).
2. `environments.create({config:{type:"cloud"}})` → `env_…` stored (decorative for local).
3. `sessions.create({agent, environment_id})` → spawn `claude` child; session `status: idle`
   (awaiting first message); return `session_…`.
4. Client opens `events/stream` (SSE). Server registers a subscriber. **No replay** — only events
   emitted after this point (matches MA semantics). Heartbeats keep it alive.
5. `events.send({type:"user.message", content:[{type:"text",text}]})` → server writes a stream-json
   user line to child stdin (see §5 for the exact shape) and **echoes the `user.message` back onto
   the stream**; emits `session.status_running`.
6. Child emits stream-json lines; `translate.claudeToMa` maps each (see §5 table). The text path
   (`assistant.message.content[].text` → `agent.message`) is the verified happy path; `result` →
   `session.status_idle` with a **synthesized** MA `stop_reason` object.
7. Each emitted MA event is assigned `sevt_…` + `processed_at`, pushed to SSE subscribers, and
   appended to the session event log (for `events.list`).
8. Further `user.message`s are queued/streamed to the same child (multi-turn).

## 5. Event mapping

> **Ground truth.** The shapes below are pinned against the real captured local-claude stream-json in `refs/.../tools/cli-proxy.{in,out}.jsonl`. That capture contains **only** `system` / `assistant` / `result` lines (text turn) — it had **no** `tool_use` / `tool_result` / thinking lines. So the text path was verified first; the tool/thinking rows were best-effort until **2026-07-01, when a fresh live tool-exercising CLI capture confirmed them (P2-11 — see §9 item 3 + `test/fixtures/captured-tool-use|thinking|tool-result.json`)**. All rows are now verified.

Real `assistant` line (captured): `{"type":"assistant","message":{"content":[{"text":"ok","type": "text"}],"role":"assistant","stop_reason":null,…},"session_id":…}` — i.e. text lives at **`message.content[].text`**, and a `tool_use` (when present) is a **block inside that same `message.content[]` array** (`type:"tool_use"`), not a separate top-level line.

Real `result` line (captured): `{"type":"result","subtype":"success","is_error":false,"result":"ok", "stop_reason":"end_turn","usage":{…},…}` — `stop_reason` is a **bare string** (`"end_turn"`), the Messages-API stop reason of the inner turn.

**claude stream-json → MA event(s)** (`translate.claudeToMa`):

| claude line | MA event | notes |
|---|---|---|
| first activity after a `user.message` | `session.status_running` | derived state-edge, not a claude line |
| `assistant` → `message.content[]` block `type:"text"` | `agent.message` | **verified.** one per text block; text at `.text` |
| `assistant` → `message.content[]` block `type:"tool_use"` | `agent.tool_use` | **verified (P2-11, live CLI capture)** — `{id:"toolu_…",name,input}`, no `caller` |
| `user` line w/ `tool_result` block | `agent.tool_result` | **verified (P2-11, live CLI capture)** — `content` string\|array normalized, `is_error` coerced |
| `assistant` → `thinking` block | `agent.thinking` | **verified (P2-11, live CLI capture)** — `{thinking}` (+`signature` ignored) |
| `result` (`subtype:"success"`) | `session.status_idle` | with synthesized `stop_reason` object — see below |
| `result` (`is_error`) / non-zero exit / stderr | `session.error` → `session.status_terminated` | |
| `system` (init/hook) | — | structural; ignored (debug-logged) |

**Synthesized `stop_reason` (CRITICAL — do not pass claude's string through).** MA `status_idle` carries a `stop_reason` **object** `{type, event_ids}` (MA-events-steering.md L168-180), not a string.
The only semantically load-bearing value is `requires_action` (= blocked on a tool/confirmation; the documented idle-break gate is `status_idle && stop_reason?.type !== 'requires_action'`). For a normal text turn the session is *not* blocked, so translate emits `stop_reason: {type:"end_turn", event_ids:[]}` — any non-`requires_action` type satisfies the gate. The exact non-blocked `type` enum isn't named in the extracted docs; `end_turn` is provisional and **pinned against the SDK during implementation**. (~~Custom-tool `requires_action` flows are out of scope.~~ **Update 2026-06-30:** permission *and* custom-tool `requires_action` flows are now implemented — see `cloud-driver/session.ts` and the §2 Form C update above.)

**MA inbound event → claude stdin** (`translate.maToClaudeStdin`):

| MA event | action |
|---|---|
| `user.message` | write `{"type":"user","message":{"role":"user","content":"<text>"}}` to stdin (captured input uses a **bare-string** `content`; the block-array form is also accepted by the Messages API — use the captured string form, verify the array form before relying on it) |
| `interrupt` / `user.interrupt` | SIGINT the child; force `session.status_idle` (synthesized `stop_reason.type:"interrupted"`). Accept **both** type spellings — the wire payload examples use bare `interrupt` |

The exact claude stream-json field names are pinned against the captured fixtures (`refs/.../tools/cli-proxy.{in,out}.jsonl`) and re-verified against the installed `claude` version during implementation.
| thinking block (if present) | `agent.thinking` | optional |

## 6. Wire details

- **SSE framing:** `event: <ma-type>\ndata: <json>\n\n`; periodic `: heartbeat\n\n`; response
  `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`. The `data`
  JSON carries the MA `type` field; the `event:` line mirrors it. **Naming discrepancy to pin:** the
  authoritative docs disagree on whether `data.type` is the dotted full name (`session.status_running`,
  MA-curl-raw-http) or the suffix (`status_idle`, MA-events-steering L168-179). Default to the dotted
  full name on both lines; verify against the SDK's SSE parser (which form it matches on) early.
- **Object shapes (pin exact required fields against the SDK):**
  - **agent:** `{ type:"agent", id, name, model, system?, tools?, version, created_at }` — `name` +
    `model` required on create; response must include `version`.
  - **environment:** `{ type:"environment", id, name?, config:{type:"cloud"}, created_at }`.
  - **session:** `{ type:"session", id, title?, status, created_at, updated_at, archived_at:null,
    environment_id, agent, resources:[], metadata:{}, usage? }` — a typed SDK model may require
    `type`, `environment_id`, `updated_at` to deserialize, so include them.
  - **event:** `{ id:"sevt_…", type, processed_at, …payload }` (`processed_at` may be `null` until
    processed; a local backend processes immediately).
- **IDs:** prefixes `agent_`, `env_`, `session_`, `sevt_` (confirmed from binary strings + fixtures).
- **Auth:** local PoC accepts any `x-api-key`; accepts `anthropic-beta: managed-agents-2026-04-01`
  and `anthropic-version`. No real auth (documented limitation).
- **Error envelope:** `{ "type":"error", "error":{"type","message"}, "request_id":"req_…" }`; unknown
  session → 404 `not_found_error`; malformed/missing-required → 400 `invalid_request_error`.

## 7. Error handling

| Condition | Response |
|---|---|
| Missing `name`/`model` on agent create | 400 `invalid_request_error` |
| Missing `agent` or `environment_id` on session create | 400 `invalid_request_error` |
| Unrecognized inbound event `type` | 400 `invalid_request_error` (don't silently drop) |
| Spawn failure at session create | surfaces **asynchronously** as `session.error` + `session.status_terminated` (see Known limitations) — **not** a synchronous `500`; create returns `idle` |
| Unknown agent / environment / session id | 404 `not_found_error` |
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
  → send `user.message` → assert the SSE event order and a non-empty `agent.message`. Open the stream
  **before/concurrent with** the send (stream-first; MA stream has no replay). To avoid the
  buffered-batch race the docs warn about, assert the event *set/order* tolerantly and cross-check via
  `GET …/events` (consolidation by `id`) rather than relying on exact live timing. Use a trivial
  prompt + cheap model.
- **SDK variant (if available):** if a local official SDK exposes `beta.sessions`, add a variant that
  drives the same turn through `client.beta.sessions.*` with `base_url` → server, as the highest-
  fidelity oracle. If not released yet, the raw-HTTP E2E stands and the SDK variant is deferred.

## 9. Risks / open items (pin during implementation)

1. **SDK release lag** — a released `anthropic` SDK may not yet expose `beta.sessions` (the beta is
   `2026-04-01`). Mitigation: raw-HTTP test client is the same wire; SDK variant optional. Surface
   early in the plan's first step. **RESOLVED:** the official `@anthropic-ai/sdk` v0.105.0 *does*
   expose `beta.{agents,environments,sessions}` and is the fidelity oracle in `test/sdk.e2e.test.ts`.
2. **Exact response shapes the SDK validates — currently UNVERIFIED, likely needs changes when
   tested against a real SDK.** Doc shapes (§6) are the start; pin every required field against the
   SDK's model deserialization (agent `name`/`version`, session `type`/`environment_id`/`updated_at`).
   A missing required field fails SDK-side parsing even when the turn logic is correct. Specifically
   still unverified: `stop_reason.type:"end_turn"` enum value; a typed deserializer may also require
   `session.usage` and `agent.tools` fields we currently omit.
   **RESOLVED:** shapes pinned against the SDK v0.105.0 `.d.ts` and verified by the SDK-driven test.
   Concretely: `agent.model` is a `{ id, speed }` OBJECT (`BetaManagedAgentsModelConfig`), not a bare
   string; `agent.version` is a `number` (not `"1"`); the agent now carries the full required set
   (`description`/`system`/`tools`/`skills`/`mcp_servers`/`metadata`/`multiagent`/`updated_at`/`archived_at`).
   `stop_reason` for end_turn is exactly `{ type: "end_turn" }` (`BetaManagedAgentsSessionEndTurn`) —
   **no `event_ids`** (that field belongs to `requires_action`). Session now includes
   `title`/`outcome_evaluations`/`stats`/`usage`/`vault_ids`, and `session.agent` is a resolved
   SNAPSHOT (`BetaManagedAgentsSessionAgent`) built from the created agent, not the raw ref the client sent.
3. **claude stream-json schema** — the text path (`assistant.message.content[].text`, `result`
   bare-string `stop_reason`) is **verified** against the captured fixture. The `tool_use` /
   `tool_result` / `thinking` mapping rows are now **VERIFIED (2026-07-01, P2-11)** against **real
   claude CLI stream-json captured live** — driving `claude --print --output-format stream-json
   --input-format stream-json --permission-prompt-tool stdio` through a Bash tool turn (the exact
   subprocess wire `translate.ts` consumes) yielded verbatim: `tool_use{type,id:"toolu_bdrk_…",name,input}`
   (**no `caller`** in the assembled block), `thinking{type,thinking,signature}`, `tool_result{type,tool_use_id,content(string|array),is_error(true|false|null|absent)}` —
   and `translate.ts` maps all correctly (ignores `signature`, normalizes string→block-array, coerces `is_error`).
   The earlier layer caveat (proxy = Messages-API wire vs. CLI stream-json wire) is **closed**: the CLI
   wire was captured directly and matches. Pinned by `test/translate.test.ts` against `test/fixtures/captured-tool-use|thinking|tool-result.json`
   (tool_use/thinking/first-tool_result are verbatim CLI captures; the array/is_error tool_result variants
   are real proxy captures of the same block family). Re-verify if the installed `claude` version changes its wire.
4. **SSE `data.type` naming — UNRESOLVED, likely needs changes when tested against a real SDK.**
   Authoritative docs disagree (dotted `session.status_running` vs suffix `status_idle`). Pin which
   form the SDK's SSE parser matches on before trusting either.
   **RESOLVED (moot):** the SDK's SSE decoder dispatches on the SSE `event:` line, not on a
   `data.type` field, so the `data.type` naming disagreement does not affect deserialization — the
   SDK-driven stream test decodes our events end-to-end regardless of the inner `type` spelling.
5. **`POST /events` response shape — currently UNVERIFIED, likely rejected by a real SDK.** The
   endpoint currently returns `{ok:true}`, which is **not** a documented MA shape. A real
   `client.beta.sessions.events.send` may expect an event object / `202 Accepted` and could reject
   `{ok:true}` during deserialization. Pin the real shape against the SDK before trusting it.
   **RESOLVED:** the SDK type is `BetaManagedAgentsSendSessionEvents = { data?: Array<...> }`. The
   handler now returns `{ data: <echoed events> }` (the events it stamped with id + processed_at),
   and the SDK-driven test asserts `Array.isArray(sendResult.data)`.
6. **Model/cost in E2E** — use the cheapest model + a trivial prompt; mark the live E2E so it can be
   skipped in constrained runs.

## 10. Runtime

Bun + TypeScript. `Bun.serve` for HTTP/SSE; `Bun.spawn` for the child. Node fallback possible but not targeted. No web framework — a small hand-rolled router (≤ the endpoint table above).

## Known limitations (PoC)

- **Unbounded store / `live` growth.** Sessions, events, and the `live` subscriber map are never
  reaped. Archiving stops the child process but does not delete the session entry or its events;
  long-lived servers accumulate memory.
- **Spawn failure is asynchronous.** A failed `claude` spawn surfaces as a `session.error` /
  `session.status_terminated` event stream, not a synchronous `500` at `POST /v1/sessions` create
  time. The create call returns `idle` regardless.
- **`readJson` uses `any`.** Request bodies are parsed at the boundary with `any`; field access is
  unchecked rather than schema-validated.
- **`SessionObj.status` is mutated in place.** The status field is reassigned on the stored object
  (single-threaded Bun event loop, so no data race), rather than replaced immutably.
