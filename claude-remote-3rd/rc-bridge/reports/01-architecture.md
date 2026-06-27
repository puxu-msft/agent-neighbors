# 01 — Architecture & lifecycle

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** = certain (proven by quoted code), **[I]** = inferred.
>
> **Naming-transition note (Stage 0, 2026-06-27):** this report predates the `ingress` → `ccr-ingress` member rename (ADR-007). Body references to `claude-remote-3rd/ingress` (and `ingress/…` paths) now live under `claude-remote-3rd/ccr-ingress/`. The prose is preserved verbatim as the point-in-time reverse-engineering record; the repo-wide name migration is batched into Stage 5.

## The two planes

Remote Control makes **outbound HTTPS only** and splits into a control plane and a per-session data plane.

```
                  CONTROL PLANE  (api.anthropic.com, anthropic-beta: environments-2025-11-01)
  ┌─ claude CLI ─┐  POST /v1/environments/bridge              ─► register environment  ◄─ {environment_id, environment_secret}
  │  (your box)  │  GET  /v1/environments/{id}/work/poll      ─► poll ~2s               ◄─ work item {id, data, secret}
  │              │  POST /v1/environments/{id}/work/{wid}/ack|stop|heartbeat
  │              │  POST /v1/environments/{id}/bridge/reconnect
  │              │  POST /v1/sessions                          ─► create session (source:"remote-control", ccr-byoc)
  └──────────────┘
        │  work secret  = base64url JSON { version:1, session_ingress_token, api_base_url }
        ▼
                  DATA PLANE  (api_base_url from the work secret — server-chosen, e.g. bridge.claudeusercontent.com)
        per session under  ${api_base_url}/v1/code/sessions/{sid}
          INBOUND  (server→CLI):  GET  …/worker/events/stream      SSE, resume by sequence_num
          OUTBOUND (CLI→server):  POST …/worker/events             durable client events (batch ≤100)
                                  POST …/worker/internal-events
                                  POST …/worker/events/delivery    delivery acks {event_id,status}
                                  PUT  …/worker                    {worker_status, worker_epoch, requires_action_details?}
                                  POST …/worker/heartbeat          {session_id, worker_epoch}
```

Key consequence for a third-party server: **the work secret lets the (control-plane) server choose the data-plane host.** Once you *are* the control plane, you can point `api_base_url` at yourself — the client honors it for the v2 SSE data plane. (Only the **legacy v1 WS** builder `VVl` does the `localhost → ws/v2`, else `wss/v1` scheme-switch; that branch is not taken when `use_code_sessions:true`, i.e. on the live path.) [C]

## Why the events say "ws" but it's SSE

The analytics events are named `tengu_bridge_repl_ws_connected` / `_ws_closed`, and a builder `VVl` *does* construct a real `wss://…/session_ingress/ws/{id}` URL — but that is the **v1/legacy** path, only taken for `localhost` or when `use_code_sessions` is off. The live **v2 (CCR) path** for `bridge.claudeusercontent.com` is **SSE GET + HTTP POST**. The `repl_ws_*` events fire on SSE connect/close; the name is legacy. WS close-codes seen by the upper layer (4090 epoch-superseded, 4091 init-failed, 4092 generic) are **synthetic** — there is no real WS frame layer. [C]

## Session lifecycle

1. **Eligibility gate** (`getBridgeDisabledReason` / `ter`, line 348994) — see report 02 §gating. First failure aborts.
2. **Register environment** → `{environment_id, environment_secret}` (report 02).
3. **Poll loop** (`m1o`/`runBridgeLoop`, ~line 328400+) GET-polls `…/work/poll`. Below capacity → poll ~2 s; at capacity → heartbeat-only / long sleep (report 03). A work item means "spawn/attach a session". [C]
4. **Per work item**: decode the work secret → `session_ingress_token` + `api_base_url`; `acknowledgeWork`; spawn a child session that opens its **own** data-plane transport (SSE in + POST out) to `${api_base_url}/v1/code/sessions/{sid}`. The poll loop and the session transport are **independent connections**. [C]
5. **Run**: inbound `user`/control events drive the Agent SDK loop; outbound `assistant`/`stream_event`/`result` events + `PUT /worker` status flow back (report 04).
6. **Teardown**: `result` → `worker_status:"idle"`; `system/worker_shutting_down`; `POST …/work/{id}/stop`; `POST /v1/sessions/{id}/archive`. Network-unreachable > 10 min → poll loop gives up and exits. [C]

## Invocation modes

| Mode | Command | Behavior | Anchor |
|---|---|---|---|
| Server mode | `claude remote-control` (alias `rc`) | long-running multiplexer, registers an environment, serves many sessions; QR/URL printed | line 417584 → `bridgeMain` |
| Interactive | `claude --remote-control [name]` / `--rc` | normal local TUI **plus** remotely controllable | line 417545 |
| In-session toggle | `/remote-control [name]` / `/rc` | connect/disconnect current session; carries history | line 324373 |

**Spawn modes** (`MMf = ["session","same-dir","worktree"]`, line 329107): `same-dir` (default, all sessions share cwd), `worktree` (each session its own git worktree; requires a repo or a WorktreeCreate hook else `process.exit(1)`), `session` → normalized `single-session` (serves exactly one, capacity forced to 1). Resolution precedence: resume →`--spawn` → saved `remoteControlSpawnMode` config → gate default `same-dir`. **`--capacity`** default `32` (`YVl`), mutually exclusive with single-session; sent as `max_sessions` at registration. When `activeSessions >= max_sessions` the loop stops fetching work ("At capacity"). [C]

Session **title** precedence: `--name`/arg → `/rename` → last meaningful conversation message → auto `<hostname-or-prefix>-<random-slug>` (prefix via `--remote-control-session-name-prefix` / `CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX`, default hostname; `RVt`/`aol`, line 252037). [C]

## Teleport vs bridge (distinct mechanisms, shared cloud-session endpoint)

Both create a cloud session via `POST /v1/sessions` (`anthropic-beta: ccr-byoc-2025-07-29`), but:

- **Remote Control / bridge** registers your **local machine** as a controllable *environment* and keeps execution **on your box**; the phone/browser is a window. (`source:"remote-control"`.)
- **Teleport** (`/teleport`, `/tp`, `--teleport <id>`) **uploads local working state to the cloud** (a git bundle of HEAD+WIP via `tengu_ccr_bundle_upload`, line 217876, or a GitHub source; `seed_bundle_file_id`, line 218348) and runs the session **in the cloud**, then resumes locally (checkout outcome branch, fetch `/v1/code/sessions/{id}/teleport-events`, line 216711). Requires a clean git tree. [C]

They share the cloud-session data plane but differ in entry point and *where Claude executes*. Starting an ultraplan or teleport session disconnects an active bridge (only one can own the claude.ai/code interface). [C/I]

## Relationship to Managed Agents (the shared engine)

Remote Control is **not** a bespoke subsystem — it is the **Managed Agents "self-hosted environment worker" model, productized for end users**, on the same engine the public Managed Agents API (beta `managed-agents-2026-04-01`) exposes to developers. Evidence (see the official docs extracted in [`../../sessions/refs/.../managed-agents-docs/`](../../sessions/) — `MA-self-hosted-sandboxes.md`, `MA-endpoint-reference.md`):

- **Same work-queue subsystem.** MA documents `GET /v1/environments/{id}/work/stats` and `POST /v1/environments/{id}/work/{work_id}/stop` for self-hosted workers; RC's bridge uses the same `/v1/environments/{id}/work/...` namespace (`/poll`, `/{wid}/ack|stop|heartbeat`). The **`reclaim_older_than_ms`** lease-reclaim parameter appears in *both* MA's `WorkPoller` docs and RC's live poll config (`mbt`, report 03) — same name, same mechanism. The 2.1.191 binary even embeds the MA poller vocabulary (`WorkPoller`, `self_hosted`, `managed-agents-2026-04-01`). [C]
- **Same client data plane.** The remote client (phone/web) drives an RC session via `POST /v1/sessions/{id}/events`
  + `GET …/events/stream` (SSE) — the *same* events surface an MA SDK client uses. [C]

**Where RC differs (it pushes self-hosting to the limit):** in MA's self-hosted Role 2, Anthropic runs the **agent loop** and your container runs only the **tools**; in RC, your local `claude` runs **both loop and tools**, and the cloud shrinks to a **relay** routing client events to/from your local worker. And the worker is **Anthropic-authored** (the `claude` CLI) rather than your own `EnvironmentWorker` code — so the third-party hard part is *redirecting* the worker (the `--sdk-url`/ingress route, see `claude-remote-3rd/ingress`), not *writing* it.

Spectrum, all on the same `/v1/sessions` + `/v1/environments` + events engine, varying only by *where the loop/tools run*: **MA cloud env** (loop+tools in cloud = Claude Code on the web) · **MA self-hosted** (loop cloud, tools your container) · **Remote Control** (loop+tools local, cloud relays) · **Teleport** (local state → cloud loop → resumed local). The three reverse-engineering exps are three impersonations of this one engine at different betas: this exp = the RC bridge (control plane), [`claude-remote-3rd/ingress`](../../ccr-ingress/) = the CCR worker ingress (data plane), and [`claude-remote-3rd/sessions`](../../sessions/) = the public MA `/v1/sessions` API (SDK-validated) — see its [four-role taxonomy](../../sessions/reverse-engineering/managed-agents-third-party-server.md) (all three are "Role 4 — backend impersonator").

## Endpoint map (consolidated)

| Plane | Method | Path | Purpose |
|---|---|---|---|
| control | POST | `/v1/environments/bridge` | register environment |
| control | DELETE | `/v1/environments/bridge/{id}` | deregister environment (teardown) |
| control | GET | `/v1/environments/{id}/work/poll` | poll for work (≤2s) |
| control | POST | `/v1/environments/{id}/work/{wid}/ack` | accept work |
| control | POST | `/v1/environments/{id}/work/{wid}/stop` | finish/abort work |
| control | POST | `/v1/environments/{id}/work/{wid}/heartbeat` | extend lease (heartbeat mode) |
| control | POST | `/v1/environments/{id}/bridge/reconnect` | re-queue a session (token expiry) |
| control | POST | `/v1/sessions` | create cloud session record |
| control | GET | `/v1/sessions/{id}` | fetch session |
| control | POST | `/v1/sessions/{id}/archive` | archive on teardown |
| data | GET (SSE) | `{api_base_url}/v1/code/sessions/{sid}/worker/events/stream` | inbound client events |
| data | POST | `…/worker/register` | worker handshake (returns `worker_epoch`) |
| data | GET | `…/worker` | worker-state restore on `initialize()` (404-tolerant) |
| data | POST | `…/worker/events` | outbound durable events |
| data | POST | `…/worker/internal-events` | internal/compaction events |
| data | POST | `…/worker/events/delivery` | delivery acks |
| data | PUT | `…/worker` | worker status + metadata |
| data | POST | `…/worker/heartbeat` | data-plane heartbeat (~20s) |
| client | POST | `/v1/code/sessions/{id}/events` | (remote client→server) user input |
| client | PUT | `/v1/code/sessions/{id}` | (remote client) rename |
| aux | GET/PATCH | `/api/claude_code/notification/preferences` | push/email prefs |
