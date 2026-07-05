# claude-remote-3rd/managed-agents-api — local Anthropic-compatible Managed Agents backend

Experiment: **run Claude Code agents locally behind a self-hosted, Anthropic-compatible managed-agents
`/v1/sessions` endpoint.** A local server speaks the Cloud Managed Agents wire protocol (beta `managed-agents-2026-04-01`); the agent loop executes locally via a `claude` stream-json subprocess.
The official `@anthropic-ai/sdk` (pointed at the server via `baseURL`) drives it unmodified — verified end-to-end against real `claude`.

## Why

The Managed Agents API (`/v1/agents`, `/v1/sessions`, `/v1/sessions/{id}/events…`) is plain HTTPS with header-only auth. A client (the official SDK, `ant`, or your own orchestrator) drives *sessions* by sending/receiving *events*. Nothing forces the backend to be Anthropic's cloud: point the client's `baseURL` at a local server that speaks the same wire, and the agent loop can execute wherever you want — here, a local `claude` subprocess. Execution and data stay on your machine while reusing the managed-agents client surface. This is **Role 4** ("backend impersonator / self-hosted MA backend") from [`reverse-engineering/managed-agents-third-party-server.md`](reverse-engineering/managed-agents-third-party-server.md).

## Layout

| Path | What |
|---|---|
| `src/` | The local MA-compatible server (TypeScript, Bun) |
| `remote-client/` | Pure-HTTP "remote client" lib (create + events-stream SSE + send) — the claude.ai/code side; drives a session over the public surface |
| `events/` | Opt-in real-time SSE on Redis Streams (`fanout.ts` emit + per-replica pump + relay; `config.ts`; `contract.md`) — cross-replica fanout/subscribe/reconnect; SQLite stays the archive (ADR-025) |
| `test/` | Unit (translation, store, sse) + E2E (raw-HTTP + official-SDK full-turn) + skippable live tests |
| `docs/` | Design spec + the original implementation plan |
| `reverse-engineering/` | Protocol report + extraction script (raw data stays local-only in `refs/`) |

## Status — works, SDK-validated

- Official `@anthropic-ai/sdk@0.105.0` (`client.beta.{agents,environments,sessions}.* + events.stream/send`)
  drives a full turn against the server.
- Verified end-to-end against **real local `claude`**, both via raw HTTP and via the official SDK
  (`CCM_LIVE=1`).
- Response shapes pinned faithful to the SDK's `.d.ts` declarations. Open items + scope: see the spec §9
  and "Known limitations".

## Run / test

```bash
cd claude-remote-3rd/managed-agents-api
bun install                    # @anthropic-ai/sdk (devDependency, the fidelity oracle)
bun test                       # unit + E2E (fake-claude + official SDK, no cost)
CCM_LIVE=1 bun test test/live.smoke.test.ts   # real claude turns (costs tokens; needs claude on PATH)
bun run start                  # serve on :8787, backed by real `claude`
```

Point an official-SDK / raw-HTTP managed-agents client at `http://localhost:8787` (`baseURL` / `ANTHROPIC_BASE_URL`). Implemented surface: `POST /v1/agents`, `GET /v1/agents/{id}`, `POST /v1/environments`, `GET /v1/environments/{id}`, `POST|GET /v1/sessions[/{id}]`, `POST|GET /v1/sessions/{id}/events`, `GET /v1/sessions/{id}/events/stream`, `POST /v1/sessions/{id}/archive`. Scope + caveats: [`docs/2026-06-24-ma-local-backend-design.md`](docs/2026-06-24-ma-local-backend-design.md).

### Execution backends / 执行后端

A session's execution backend is chosen by its environment's `config.type` (dispatched in `routes/server.ts`):

| `env.config.type` | Backend | Runs on | Driver |
|---|---|---|---|
| `cloud` (default) | in-proc `claude` subprocess | this process | `cloud-driver/` |
| `bridge` | remote worker via rc-bridge/ccr-ingress | your container | `bridge-driver/` (needs an injected engine) |
| `codex` | Codex via codex-broker's `CodexConnection` pool | this process (shared `codex app-server`) | `codex-driver/` ([ADR-029](../docs/decisions/2026-07-04-codex-broker-ma-backend.md); needs `MA_CODEX=1`) |

会话的执行后端由其环境的 `config.type` 选择（在 `routes/server.ts` 分派）：`cloud`（默认，in-proc `claude` 子进程）/ `bridge`（经 rc-bridge/ccr-ingress 的远程 worker）/ `codex`（经 codex-broker 的 `CodexConnection` 池跑 Codex，同进程共享一个 `codex app-server`，需 `MA_CODEX=1`，见 [ADR-029](../docs/decisions/2026-07-04-codex-broker-ma-backend.md)）。

**Per-session identity (cloud only, [ADR-035](../docs/decisions/2026-07-05-ma-native-s1-session-identity.md)).** The `cloud` backend now spawns `claude` **per session** with a caller-or-minted `--session-id` (via a per-session `buildClaudeArgv` builder replacing the global `DEFAULT_ARGV`), a per-session working directory, and reads `env.config.{cwd,spawn_mode}`. These placement keys are **cloud-only** — the `bridge`/`codex` branches silently ignore them. `POST /v1/sessions` accepts a non-SDK request field **`claude_session_id`** (a UUID): caller-supplied wins, else MA mints one (`crypto.randomUUID()`); a duplicate live id is rejected `409`. This is distinct from `SessionObj.id` (= `session_<ULID>`). The resolved `claude_session_id`, `cwd`, and `spawn_mode` are persisted for observability as a **JSON string** under `metadata["ma:runtime"]` — never as new top-level `SessionObj` fields, so the SDK wire shape is unchanged (Role-4). `spawn_mode` is persisted but no `--spawn` flag is emitted yet (deferred). Billed smoke vs real claude 2.1.191: the passed `--session-id` echoes back in `system/init` (the reported id; transcript-resume is still owned by a later gate).

**per-session 身份（仅 cloud，[ADR-035](../docs/decisions/2026-07-05-ma-native-s1-session-identity.md)）。** `cloud` 后端现在**按会话** spawn `claude`，带调用者提供或铸造的 `--session-id`（经取代全局 `DEFAULT_ARGV` 的 per-session `buildClaudeArgv` builder）、per-session 工作目录，并读取 `env.config.{cwd,spawn_mode}`。这些落位 key 是 **cloud-only**——`bridge`/`codex` 分支静默忽略。`POST /v1/sessions` 接受一个非 SDK 请求字段 **`claude_session_id`**（UUID）：调用者提供者胜，否则 MA 铸一个（`crypto.randomUUID()`）；重复的 live id 以 `409` 拒绝。它与 `SessionObj.id`（= `session_<ULID>`）相区别。解析出的 `claude_session_id`、`cwd`、`spawn_mode` 为可观测持久化为 `metadata["ma:runtime"]` 下的 **JSON 字符串**——绝不作为新的顶层 `SessionObj` 字段，故 SDK wire 形状不变（Role-4）。`spawn_mode` 被持久化但尚未 emit `--spawn` flag（延迟）。对真 claude 2.1.191 的 billed smoke：传入的 `--session-id` 在 `system/init` 回显（reported id；transcript-resume 仍由后续 gate 拥有）。

## Run as a long-lived service

Persistence is **on by default** (embedded SQLite, [`ADR-023`](../docs/decisions/2026-06-30-ma-sqlite-persistence.md)): the catalog + event log survive restarts, so the backend runs as a real service. Configuration is by environment variable:

| Env | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Listen port |
| `MA_BIND` | `127.0.0.1` | Bind address. Loopback is the perimeter ([`ADR-018`](../docs/decisions/2026-06-29-production-hardening.md)); set `0.0.0.0` only behind a trusted boundary |
| `MA_DATA_DIR` | `$HOME/.managed-agents` | Persistence dir (SQLite `ma.sqlite`). Created if absent |
| `MA_EPHEMERAL` | — | `=1` → in-memory store (no persistence; tests/throwaway runs) |
| `MA_IDLE_MS` | `1800000` (30m) | Idle cloud/codex sessions are reclaimed after this; `=0` disables |
| `MA_INJECT_REMOTE_IDENTITY` | — | `=1` → inject the native `CLAUDE_CODE_REMOTE_*` identity env (`CLAUDE_CODE_REMOTE_SESSION_ID` / `_ENVIRONMENT_TYPE` / `CLAUDE_CODE_REMOTE`) into cloud workers ([`ADR-035`](../docs/decisions/2026-07-05-ma-native-s1-session-identity.md)). Default off keeps the spawn env byte-equivalent to today (billed smoke: injecting it is benign — a turn completes normally) |
| `MA_CODEX` | — | `=1` → enable the **codex execution backend** ([`ADR-029`](../docs/decisions/2026-07-04-codex-broker-ma-backend.md)): spawn one shared `codex app-server` connection so `POST /environments {config:{type:"codex"}}` sessions run on Codex. Off → codex-type sessions 400. Needs the `codex` CLI on `PATH` |
| `MA_CODEX_CWD` | process cwd | Working directory for the shared codex app-server (when `MA_CODEX=1`) |
| `CCM_CLAUDE_ARGV` | `claude …` | JSON array launcher for the local model channel (operator-supplied) |
| `MA_MAX_BODY_BYTES` / `MA_MAX_EVENT_BATCH` / `MA_MAX_SESSIONS` / `MA_MAX_SSE` | `1048576` / `256` / `1000` / `1000` | DoS/footgun guards |
| `MA_REDIS_URL` | — | **Opt-in real-time SSE on Redis** ([`ADR-025`](../docs/decisions/2026-07-03-managed-agents-api-redis-sse.md)). Set → SSE events flow through per-session Redis Streams (cross-replica fanout + cross-replica subscribe + `Last-Event-ID` reconnect); SQLite stays the durable archive. Unset → in-process fanout, single-replica (default, zero redis). Independent of rc-bridge's `RC_REDIS_URL` |
| `MA_STREAM_MAXLEN` / `MA_LIVE_TTL_S` / `MA_MARKER_BEAT_MS` / `MA_PUMP_POLL_MS` | `10000` / `45` / `15000` / `2000` | Redis-mode tunables (Stream retention, liveness marker TTL + beat, pump poll). See [`events/contract.md`](events/contract.md) |
| `SHUTDOWN_GRACE_MS` | `5000` | Graceful-shutdown force-exit deadline |

**Probes:** `GET /healthz` = liveness (process up); `GET /readyz` = readiness (returns `503` unless `claude` is resolvable on `PATH` and the data dir is writable). Gate traffic on `/readyz`, restart on `/healthz`.

### Docker

The standalone entrypoint imports `../shared`, so build from the **repo root** with the module Dockerfile:

```bash
docker build -f managed-agents-api/Dockerfile -t ma-backend .          # from the repo root
docker run --rm -p 8787:8787 -v ma-data:/data \
  -v "$(command -v claude)":/usr/local/bin/claude:ro \                 # operator-supplied model channel
  ma-backend
```

The image ships only the MA backend (Role-4 scope). The `claude` binary is user-owned — mount or install it on `PATH` inside the container, or set `CCM_CLAUDE_ARGV`. The container `HEALTHCHECK` uses `/healthz`; `/readyz` needs `claude` present.

### Kubernetes probes

```yaml
livenessProbe:  { httpGet: { path: /healthz, port: 8787 }, periodSeconds: 30 }
readinessProbe: { httpGet: { path: /readyz,  port: 8787 }, periodSeconds: 10 }
```

### systemd (bare-metal)

```ini
[Service]
Environment=MA_DATA_DIR=/var/lib/managed-agents MA_BIND=127.0.0.1 PORT=8787
ExecStart=/usr/bin/bun run /opt/managed-agents-api/main.ts
Restart=on-failure
# Reverse-proxy in front for TLS; probe /readyz for readiness.
```

## Source-of-truth data (local-only)

The authoritative managed-agents docs and the captured real `claude` stream-json live under the git-ignored `refs/claude-code-2.1.175/` tree (proprietary Anthropic material — do not commit). The extracted content is Claude Code **2.1.175** (verified). Small representative captures are copied into `test/fixtures/` as committed test fixtures. See [`reverse-engineering/README.md`](reverse-engineering/README.md) to regenerate.
