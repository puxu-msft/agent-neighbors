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

Point an official-SDK / raw-HTTP managed-agents client at `http://localhost:8787` (`baseURL` / `ANTHROPIC_BASE_URL`). Implemented surface: `POST /v1/agents`, `GET /v1/agents/{id}`, `POST /v1/environments`, `GET /v1/environments/{id}`, `POST|GET /v1/sessions[/{id}]`, `POST|GET /v1/sessions/{id}/events`, `GET /v1/sessions/{id}/events/stream`, `POST /v1/sessions/{id}/archive`, plus a co-mounted Streamable-HTTP **MCP server at `/mcp`** (the fifth face — see below). Scope + caveats: [`docs/2026-06-24-ma-local-backend-design.md`](docs/2026-06-24-ma-local-backend-design.md).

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

**Native config passthrough (cloud only, [ADR-036](../docs/decisions/2026-07-06-ma-native-s3-config-mcp.md)).** The `cloud` backend now honors the agent snapshot's **`model` / `system` / `tools` / `mcp_servers`** and `env.config`'s **`permission_mode` / `add_dirs` / `config_dir`**, composed onto the per-session argv by the extended `buildClaudeArgv`. Two structurally-separate MCP surfaces coexist: the **high-level curated** `acp-custom` sdk-MCP server (`custom_tools` / fs `editor_*` wrappers — unchanged) and the **low-level raw** surface — agent `mcp_servers` written to claude's native `--mcp-config` (a per-session temp file, cleaned up on teardown), accepting the SDK **url** type (`{name,type:'url',url}` = http/sse) PLUS an accepted non-SDK **stdio** extension (`{name,type:'stdio',command,args?}`). claude itself is the MCP client — MA only writes the config file (no `@modelcontextprotocol/sdk` dependency). This **partially supersedes [ADR-022](../docs/decisions/2026-06-30-form-c-mcp-scope.md)** for the ma-api `mcp_servers` surface only; the acp-adapter's ACP `session/new.mcpServers` stays accepted-and-ignored. Behavior is **permissive by default** (`MA_WORKER_CONFIG_MODE=inherit`): nothing stripped, `--allowedTools`/`--strict-mcp-config` NOT emitted, agent-config flags added on top of the inherited server config. `--model` is always emitted (required field); agent `tools` map `enabled:false→--disallowedTools` and `permission_policy` to the gate axis; `--allowedTools` is emitted only in `allowlist` mode (and always keeps `mcp__acp-custom__*` so custom tools survive). `CLAUDE_CONFIG_DIR` is persistent (isolated mode keys a per-session dir by `claude_session_id`); skills are deferred. Billed smoke (real claude 2.1.191): an http-MCP tool declared on the agent **fires** end-to-end, `--append-system-prompt` **suffices** for the system instruction, a custom tool **survives** a narrow allowlist, and real claude requires `--session-id` to be a UUID.

**原生配置透传（仅 cloud，[ADR-036](../docs/decisions/2026-07-06-ma-native-s3-config-mcp.md)）。** `cloud` 后端现在兑现 agent 快照的 **`model` / `system` / `tools` / `mcp_servers`** 与 `env.config` 的 **`permission_mode` / `add_dirs` / `config_dir`**，由扩展的 `buildClaudeArgv` 合成到 per-session argv 上。两张结构上独立的 MCP 面并存：**高层精选**的 `acp-custom` sdk-MCP server（`custom_tools` / fs `editor_*` 包装——不变）与**底层裸**面——agent `mcp_servers` 写进 claude 原生 `--mcp-config`（per-session 临时文件、拆除时清理），接受 SDK **url** 型（`{name,type:'url',url}` = http/sse）外加接受的非-SDK **stdio** 扩展（`{name,type:'stdio',command,args?}`）。claude 自己是 MCP client——MA 只写配置文件（无 `@modelcontextprotocol/sdk` 依赖）。这对 ma-api 的 `mcp_servers` 面**部分取代 [ADR-022](../docs/decisions/2026-06-30-form-c-mcp-scope.md)**；acp-adapter 的 ACP `session/new.mcpServers` 仍 accepted-and-ignored。行为**默认宽松**（`MA_WORKER_CONFIG_MODE=inherit`）：**不**裁剪，`--allowedTools`/`--strict-mcp-config` 不 emit，agent-config flag 叠加在继承的 server 配置之上。`--model` 总 emit（必填字段）；agent `tools` 把 `enabled:false→--disallowedTools`、`permission_policy` 映射到 gate 轴；`--allowedTools` 仅在 `allowlist` 模式 emit（且总保 `mcp__acp-custom__*` 令 custom tools 存活）。`CLAUDE_CONFIG_DIR` 持久（isolated 模式按 `claude_session_id` keyed 一个 per-session 目录）；skills 推迟。Billed smoke（真 claude 2.1.191）：声明在 agent 上的 http-MCP 工具端到端**触发**、`--append-system-prompt` 对系统指令**充分**、custom tool **熬过**窄 allowlist、真 claude 要求 `--session-id` 是 UUID。

**Reawaken / hibernate lifecycle (cloud only, [ADR-037](../docs/decisions/2026-07-06-ma-native-s2-reawaken.md)).** An idle-reclaimed or restart-orphaned **cloud** session no longer terminates — it **HIBERNATES** (its `claude` child is freed, but its transcript is kept) and **REAWAKENS** on the next inbound event via native `claude --resume <claude_session_id>`, reusing the **persisted** `cwd` + `spawn_mode` + `config_dir` + config mode (read back, not recomputed) so prior context is replayed. The reawaken happens synchronously at the `POST /v1/sessions/{id}/events` guard, transparent to the caller — no 404/409, and a stream opened before hibernation keeps receiving events. A hibernated session reports wire status **`idle`** (no SDK-enum change, Role-4). If the transcript is genuinely gone (purged / creds null), reawaken falls back to a **fresh** session honestly, emitting an observable **`session.reawaken_fresh`** signal — never silently pretending continuity. Boot reconciliation preserves resumable orphans as hibernated (the first post-restart inbound reawakens them). A billed A3 continuity proof (real claude 2.1.191) confirmed the reawakened model **recalls prior context end-to-end** in BOTH `inherit` and `isolated` modes. Hibernate is **on by default** (`MA_HIBERNATE=0` reverts to today's terminate-on-idle, byte-equivalent); **codex/bridge sessions never hibernate** (codex idle-reclaims via terminate; bridge keeps RC seq-reattach).

**重新唤醒 / 休眠生命周期（仅 cloud，[ADR-037](../docs/decisions/2026-07-06-ma-native-s2-reawaken.md)）。** 被 idle 回收或重启孤儿化的 **cloud** 会话不再终止——它**休眠**（其 `claude` 子进程释放，但 transcript 保留），并在下一个 inbound 事件时经原生 `claude --resume <claude_session_id>` **重新唤醒**、复用**持久化**的 `cwd` + `spawn_mode` + `config_dir` + config mode（读回、非重算），从而重放先前上下文。重新唤醒在 `POST /v1/sessions/{id}/events` guard 处同步发生、对调用者透明——无 404/409，且休眠前打开的 stream 继续收事件。休眠会话报 wire status **`idle`**（无 SDK-enum 改动，Role-4）。若 transcript 确实不在了（被清 / 凭据 null），重新唤醒**诚实**回落为一个 **fresh** 会话、emit 可观测的 **`session.reawaken_fresh`** 信号——绝不静默伪装连续性。boot reconcile 把可恢复孤儿保为休眠（重启后第一个 inbound 唤醒它们）。一个 billed A3 连续性证明（真 claude 2.1.191）坐实重新唤醒的模型在 `inherit` 与 `isolated` **两种**模式下**端到端回忆先前上下文**。休眠**默认开**（`MA_HIBERNATE=0` 回退到今天的 terminate-on-idle、字节等价）；**codex/bridge 会话从不休眠**（codex 经 terminate idle-reclaim；bridge 保持 RC seq-reattach）。

**HTTP MCP server face — `/mcp` (the fifth face, [ADR-038](../docs/decisions/2026-07-07-ma-native-s4-http-mcp-face.md)).** A co-mounted **Streamable-HTTP MCP server** at `/mcp` exposes the session lifecycle as MCP tools, so **any MCP client — including a spawned worker — can programmatically create and drive a same-project peer** with no external operator/SDK client (the user's Q5 keystone: "external client drives" → "a running Claude self-serves"). Transport is the sdk's `WebStandardStreamableHTTPServerTransport` (a Bun-`fetch` drop-in — no Node-http shim), stateful multi-session, direct-driving the SAME `store`/`live`/`emit`/`spawnCloudWorker` engine as `/v1/*` (zero new execution path; `createSessionInternal` + `sendTurnInternal` are shared by both faces). **Tools:** `spawn_peer` (mint a same-project cloud peer — permissive S3-inherit defaults, `cwd` = server cwd, default `bypassPermissions` so it runs its tools without wedging) · `send` / `send_and_wait` (the primary — inject a turn and return the completed-turn assistant text, gated on `status_idle{end_turn}`, durable over an idle gap via S2 reawaken) · `respond` (answer a permission gate) · `tail_events` · `interrupt` · `list_sessions` · `archive` · `create_agent` / `create_environment`. The topology is INVERTED vs codex-broker's per-session single-client stdio face ([ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)): S4 is **shared, multi-client, remote, authenticated**, so it adds (1) **auth** — optional `MA_MCP_TOKEN` (Bearer, per-request every-method, constant-time), permissive tokenless behind the loopback perimeter, + DNS-rebinding protection + a refuse-`/mcp`-unauthenticated-when-`MA_BIND`-is-non-loopback guard; (2) **per-connection ownership** — a drive/observe tool rejects a `session_id` the caller didn't spawn (404, no existence leak); (3) a **layered, churn-proof spawn quota** (global `MA_MCP_SPAWN_QUOTA` + per-connection `MA_MCP_SPAWN_QUOTA_PER_CONN`, hibernate-aware) that bounds a recursive `spawn_peer` fork-bomb; (4) **owner-disconnect + idle-TTL reaping** of orphaned peers. A billed live E2E (real claude) confirmed an independent MCP client drives a real peer turn end-to-end (`spawn_peer` → `send_and_wait "say X"` → the real model's assistant text contains X). `SessionStatus` is untouched and no new top-level `SessionObj` field is added (Role-4). Spawn depth rides in the worker ENV as an S5 seam (inert in S4).

**HTTP MCP server 面 —— `/mcp`（第五张面，[ADR-038](../docs/decisions/2026-07-07-ma-native-s4-http-mcp-face.md)）。** 一张 co-mount 的 **Streamable-HTTP MCP server**（挂 `/mcp`）把会话生命周期暴露为 MCP 工具，让**任意 MCP client——包括被 spawn 的 worker——都能程序化创建并驱动一个同项目 peer**，无需外部 operator/SDK client（用户 Q5 的拱心石：「外部 client 驱动」→「运行中的 Claude 自助」）。传输用 sdk 的 `WebStandardStreamableHTTPServerTransport`（对 Bun `fetch` 是 drop-in——无 Node-http shim），stateful 多会话，直驱与 `/v1/*` **同一** `store`/`live`/`emit`/`spawnCloudWorker` 引擎（零新执行路径；`createSessionInternal` + `sendTurnInternal` 被两张面共享）。**工具：** `spawn_peer`（铸一个同项目 cloud peer——宽松 S3-inherit 默认、`cwd`=server cwd、默认 `bypassPermissions` 令其跑工具不卡在门上）· `send` / `send_and_wait`（主——注入一回合并返回完成回合的助手文本，门控在 `status_idle{end_turn}`，跨 idle gap 经 S2 唤醒耐久）· `respond`（应答权限门）· `tail_events` · `interrupt` · `list_sessions` · `archive` · `create_agent` / `create_environment`。拓扑相对 codex-broker 的每会话单客户端 stdio 面（[ADR-034](../docs/decisions/2026-07-04-codex-mcp-face.md)）**反转**：S4 是**共享、多客户端、远程、需鉴权**的，故增加 (1) **鉴权**——可选 `MA_MCP_TOKEN`（Bearer、逐请求逐方法、constant-time），loopback 边界内 tokenless 宽松，＋DNS-rebind 防护＋非-loopback `MA_BIND` 且无 token 时拒绝 `/mcp` 的守卫；(2) **逐连接归属**——drive/observe 工具拒绝调用者未 spawn 的 `session_id`（404、不泄漏存在性）；(3) **分层、churn-proof 的 spawn 配额**（全局 `MA_MCP_SPAWN_QUOTA` + 逐连接 `MA_MCP_SPAWN_QUOTA_PER_CONN`、hibernate-aware）界定递归 `spawn_peer` fork-bomb；(4) **owner-disconnect + idle-TTL 回收**孤儿 peer。一个 billed live E2E（真 claude）坐实独立 MCP client 端到端驱动一个真 peer 回合（`spawn_peer` → `send_and_wait "say X"` → 真模型的助手文本含 X）。`SessionStatus` 不动、不加新顶层 `SessionObj` 字段（Role-4）。spawn depth 作为 S5 seam 藏在 worker ENV（S4 内 inert）。

## Run as a long-lived service

Persistence is **on by default** (embedded SQLite, [`ADR-023`](../docs/decisions/2026-06-30-ma-sqlite-persistence.md)): the catalog + event log survive restarts, so the backend runs as a real service. Configuration is by environment variable:

| Env | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | Listen port |
| `MA_BIND` | `127.0.0.1` | Bind address. Loopback is the perimeter ([`ADR-018`](../docs/decisions/2026-06-29-production-hardening.md)); set `0.0.0.0` only behind a trusted boundary |
| `MA_DATA_DIR` | `$HOME/.managed-agents` | Persistence dir (SQLite `ma.sqlite`). Created if absent |
| `MA_EPHEMERAL` | — | `=1` → in-memory store (no persistence; tests/throwaway runs) |
| `MA_IDLE_MS` | `1800000` (30m) | Idle sessions are reclaimed after this; `=0` disables. Under `MA_HIBERNATE` (default on) an idle **cloud** session **hibernates** (resumable via `claude --resume` on the next inbound — [ADR-037](../docs/decisions/2026-07-06-ma-native-s2-reawaken.md)) instead of terminating; codex still terminates |
| `MA_INJECT_REMOTE_IDENTITY` | — | `=1` → inject the native `CLAUDE_CODE_REMOTE_*` identity env (`CLAUDE_CODE_REMOTE_SESSION_ID` / `_ENVIRONMENT_TYPE` / `CLAUDE_CODE_REMOTE`) into cloud workers ([`ADR-035`](../docs/decisions/2026-07-05-ma-native-s1-session-identity.md)). Default off keeps the spawn env byte-equivalent to today (billed smoke: injecting it is benign — a turn completes normally) |
| `MA_WORKER_CONFIG_MODE` | `inherit` | Cloud worker config posture ([`ADR-036`](../docs/decisions/2026-07-06-ma-native-s3-config-mcp.md)). `inherit` (default) = permissive: worker inherits the server's `~/.claude` + env, agent-config flags added, no `--allowedTools`/`--strict-mcp-config` (nothing stripped). `isolated` = a dedicated persistent `CLAUDE_CONFIG_DIR` (no operator plugins/mcp unless seeded). `allowlist` = `--strict-mcp-config` + a narrow `--allowedTools` (always keeps `mcp__acp-custom__*` so custom tools survive) |
| `MA_HIBERNATE` | on | Cloud reawaken lifecycle ([ADR-037](../docs/decisions/2026-07-06-ma-native-s2-reawaken.md)). Default on: an idle/orphaned **cloud** session hibernates (child freed, transcript kept) and reawakens via `claude --resume` on the next inbound. `=0`/`false` → today's terminate-on-idle (byte-equivalent to the pre-S2 behavior). Codex/bridge never hibernate |
| `MA_HIBERNATE_TTL_MS` | `86400000` (24h) | A hibernated session past this is **terminated for real** (emits the terminal) and its ma-derived transcript dir is removed. Bounds the resumability window + disk. Never touches the shared `~/.claude` (inherit-mode `config_dir` is null) |
| `MA_HIBERNATE_SWEEP_MS` | `300000` (5m) | Cadence of the TTL sweep that enforces `MA_HIBERNATE_TTL_MS` |
| `MA_CODEX` | — | `=1` → enable the **codex execution backend** ([`ADR-029`](../docs/decisions/2026-07-04-codex-broker-ma-backend.md)): spawn one shared `codex app-server` connection so `POST /environments {config:{type:"codex"}}` sessions run on Codex. Off → codex-type sessions 400. Needs the `codex` CLI on `PATH` |
| `MA_CODEX_CWD` | process cwd | Working directory for the shared codex app-server (when `MA_CODEX=1`) |
| `CCM_CLAUDE_ARGV` | `claude …` | JSON array launcher for the local model channel (operator-supplied) |
| `MA_MAX_BODY_BYTES` / `MA_MAX_EVENT_BATCH` / `MA_MAX_SESSIONS` / `MA_MAX_SSE` | `1048576` / `256` / `1000` / `1000` | DoS/footgun guards |
| `MA_MCP_TOKEN` | — | Bearer token for the `/mcp` face ([ADR-038](../docs/decisions/2026-07-07-ma-native-s4-http-mcp-face.md)). Set → every `/mcp` request (all methods) must carry `Authorization: Bearer <token>` (constant-time compare), else `401`. Unset → permissive behind the `MA_BIND=127.0.0.1` loopback perimeter. **Any network exposure — including a reverse proxy fronting a loopback bind — MUST set this** (`MA_BIND` is a bind hint, not a reachability boundary); DNS-rebind protection + a refuse-when-`MA_BIND`-non-loopback-and-no-token guard are on by default |
| `MA_MCP_SPAWN_QUOTA` / `MA_MCP_SPAWN_QUOTA_PER_CONN` | `32` / `8` | Layered `spawn_peer` quota. The **global** cap is churn-proof (keyed on server state, not the client's `mcp-session-id`) and bounds a recursive fork-bomb; the **per-connection** sub-cap bounds a single noisy client. A spawned peer holds its slot while live OR hibernated, freed on terminal (archive/terminate/TTL-sweep/owner-disconnect reap) |
| `MA_MCP_SESSION_TTL_MS` / `MA_MCP_MAX_CONNECTIONS` | `1800000` (30m) / `256` | An idle `/mcp` connection is evicted after the TTL (its owned peers reaped, same as owner-disconnect); the connection cap bounds an initialize-flood |
| `MA_MCP_MAX_DEPTH` / `MA_MCP_MAX_BODY_BYTES` | `3` / `4194304` (4 MiB) | Recursive `spawn_peer` depth ceiling (inert in S4 — external clients are depth 0; the S5 callback forwards depth in the worker ENV) / a relaxed body cap for `/mcp` (a `spawn_peer` carries a big `system_prompt`/`config`) |
| `MA_MCP_KEEP_ORPHANS` | — | `=1` → on owner-disconnect, keep the owned peers alive+resumable (release-but-uncounted) instead of reaping them. **Relaxes the `spawn_peer` fork-bomb bound from `MA_MCP_SPAWN_QUOTA` down to the global `MA_MAX_SESSIONS` cap** (orphans accumulate undriveable until idle/hibernate-TTL); a S5 durable-ownership seam, off by default |
| `MA_MCP_ALLOWED_ORIGINS` / `MA_MCP_ALLOWED_HOSTS` | localhost variants / — | DNS-rebinding allow-lists for the `/mcp` transport. Origin is enforced by default (the browser-rebind threat always carries an `Origin`); Host pinning is opt-in (the loopback default's dynamic port defeats an exact Host match) |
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
