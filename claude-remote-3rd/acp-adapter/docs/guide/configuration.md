# Configuration reference / 配置参考

The complete flat index of every `CLAUDE_ACP_*` environment variable, grouped by family. This is the master reference other guide pages link into. / 所有 `CLAUDE_ACP_*` 环境变量的完整扁平索引，按家族分组。本页是其它指南页链入的主参考。

## How config works / 配置如何工作

Every knob is an **environment variable read at process launch** — there is no config file. Each enhancement is **default-off / zero-cost**: an unset var means stock behavior, so a bare `bunx claude-acp` is byte-identical to the stock stdio agent. / 每个开关都是**进程启动时读取的环境变量**——没有配置文件。每项增强都**默认关闭、零成本**：变量未设 = 原生行为，因此裸跑 `bunx claude-acp` 与原生 stdio 智能体字节一致。

### Scope: operator-locked vs client-overridable / 作用域：operator-locked 与 client-overridable

**Every `CLAUDE_ACP_*` variable in this reference is operator-locked.** It is set by whoever launches the process (the operator) and can **never** be flipped by a connected ACP client — not via `_meta.claudeCode.options`, not over the wire. The security-sensitive families (shim, telemetry, web-search) enforce this explicitly: the engine strips any client-supplied `CLAUDE_ACP_SHIM*` before reading it, and telemetry/web-search are documented "env-only, never client-overridable." / **本参考中每个 `CLAUDE_ACP_*` 变量都是 operator-locked。** 由启动进程者（operator）设定，连接进来的 ACP 客户端**绝不能**翻转它——不能经 `_meta.claudeCode.options`、不能经线上。安全敏感家族（shim、遥测、联网搜索）显式强制这点。

The genuinely **client-overridable** knobs (per-turn model, effort) are **not** `CLAUDE_ACP_*` env vars at all — they ride the ACP session-config surface (`session/set_config_option` "model", `_meta.claudeCode`). See [Capabilities](capabilities.md) and [Security & operations](security-and-operations.md) for that split. / 真正 **client-overridable** 的开关（逐轮 model、effort）**根本不是** `CLAUDE_ACP_*` 环境变量——它们走 ACP 会话配置面（`session/set_config_option` 的「model」、`_meta.claudeCode`）。该拆分见 [Capabilities](capabilities.md) 与 [Security & operations](security-and-operations.md)。

Booleans use an **exact-token** convention (fail-safe, no loose truthiness): `1` / `on` / `frames` / `server` as documented per var — any other value falls back to the default. / 布尔量用**精确令牌**约定（fail-safe，无宽松真值）：按每个变量文档所示的 `1` / `on` / `frames` / `server`——其它值一律回落到默认。

---

## Core / mode / 核心与模式

Front-end selection and (in server mode) the bind. Source: [`src/config.ts`](../../src/config.ts). See [Getting started](getting-started.md) · [Agent mode](agent-mode.md) · [Server mode](server-mode.md). / 前端选择与（服务器模式下的）绑定。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_MODE` | `agent` | `agent` = one stdio ACP connection per subprocess; `server` = a long-lived WS/HTTP listener serving many connections | operator-locked |
| `CLAUDE_ACP_HOST` | `127.0.0.1` | server-mode bind address. Loopback by default; a non-loopback bind is a browser-reachable code-execution surface and requires a bearer token (front it with a reverse proxy + `wss://`) | operator-locked |
| `CLAUDE_ACP_PORT` | *(unset)* | server-mode TCP port. **Required** in server mode (startup fails closed without a valid `1..65535`) | operator-locked |

## Server / auth / 服务器与鉴权

Only consulted when `CLAUDE_ACP_MODE=server`. Source: [`src/config.ts`](../../src/config.ts), [`src/server/auth.ts`](../../src/server/auth.ts). Full page: [Server mode](server-mode.md). / 仅在 `CLAUDE_ACP_MODE=server` 时生效。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_AUTH_TOKEN` | *(unset)* | bearer token required on every connection, checked at the entry **before** the SDK (constant-time compare). Server mode **fails closed** without it unless `ALLOW_NO_AUTH=1` | operator-locked |
| `CLAUDE_ACP_ALLOW_NO_AUTH` | `0` | set `1` to run with NO token on a trusted loopback network (escape hatch; an unauthenticated port drives real `claude` tool execution). A non-loopback bind still requires a token regardless | operator-locked |
| `CLAUDE_ACP_ALLOWED_ORIGINS` | *(empty)* | comma-separated `Origin` allowlist (DNS-rebinding defense — a browser page's `Origin` won't match). A request with **no** `Origin` (Zed/curl/SDK clients) always passes; a present-but-unlisted `Origin` is rejected `403`. **Host is captured but not yet enforced** (Origin-only today) | operator-locked |
| `CLAUDE_ACP_MAX_SESSIONS` | `8` | global ceiling on concurrent `claude` subprocesses across all connections; at capacity an idle session is LRU-evicted | operator-locked |
| `CLAUDE_ACP_SESSION_IDLE_TTL_MS` | `1800000` (30 min) | tear down a session idle this long, reclaiming its subprocess. `0` disables idle eviction. A reconnecting client re-materializes state via `session/load` | operator-locked |

## Session isolation / 会话隔离

Per-session sandboxing of the spawned `claude`. Only takes effect in server mode (stdio inherits the process env). Source: [`src/config.ts`](../../src/config.ts), [`src/frontend/server.ts`](../../src/frontend/server.ts) (`makeEnvForSession`). Full page: [Security & operations](security-and-operations.md). / 对派生 `claude` 的逐会话沙箱化。仅在服务器模式生效（stdio 继承进程环境）。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_SESSION_CONFIG_DIR_BASE` | *(unset)* | per-session `CLAUDE_CONFIG_DIR` isolation: the manager sets `CLAUDE_CONFIG_DIR=<base>/<sessionId>` for each session (history/auth/transcripts isolated between sessions). Unset → all sessions share the process's `CLAUDE_CONFIG_DIR` | operator-locked |
| `CLAUDE_ACP_SESSION_NAMESPACE_PREFIX` | *(unset)* | per-session intercom namespace: the manager sets `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=<prefix>-<sessionId>`. Unset → inherit the ambient namespace | operator-locked |

## Backend / 后端

Which execution backend the adapter drives. Source: [`src/driver/config.ts`](../../src/driver/config.ts). Full page: [Backends](backends.md). / 适配器驱动哪个执行后端。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_BACKEND` | `local` | `local` = the in-process Agent SDK → local `claude` binary; `managed-agents` = a self-hosted Managed-Agents `/v1/sessions` backend (Form C) | operator-locked |
| `CLAUDE_ACP_MA_BASE_URL` | *(unset)* | Managed-Agents base URL, e.g. `http://localhost:8787`. **Required** when `CLAUDE_ACP_BACKEND=managed-agents` | operator-locked |
| `CLAUDE_ACP_API_KEY` | `sk-acp` | `x-api-key` sent to the MA backend. The config read leaves it unset; the wire applies the `sk-acp` fallback (no-op'd by the local impersonator, but required by the wire) | operator-locked |
| `CLAUDE_ACP_BETA` | `managed-agents-2026-04-01` | `anthropic-beta` header value sent to the MA backend | operator-locked |

## Shim (Form-B below-SDK tap) / Shim（Form-B 的 SDK 之下抓取）

The stream-json tap between the SDK and the real `claude`. Content capture is default-OFF. Source: [`src/shim/config.ts`](../../src/shim/config.ts). Full page: [Below-SDK tap](below-sdk-tap.md). / SDK 与真实 `claude` 之间的 stream-json 抓取。内容抓取默认关闭。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_SHIM` | `off` | `on` = the engine auto-wires the in-process (hybrid) tap; `off` is byte-identical to today, zero cost | operator-locked |
| `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` | *(unset)* | real `claude` path — **standalone bin only** (the hybrid gets it from the SDK seam) | operator-locked |
| `CLAUDE_ACP_SHIM_OUT` | *(unset)* | file/dir for the JSONL tap. Absent → no JSONL (in-memory bounded ring only). Files written `0600` unconditionally, `O_NOFOLLOW`; a group/other-writable parent dir is refused (fail-closed) | operator-locked |
| `CLAUDE_ACP_SHIM_CAPTURE` | `off` | **content capture, default-OFF.** `frames` includes the content-bearing `raw` (prompts, tool IO, assistant text) in each record — a loud opt-in warning fires. Only the exact token `frames`; requires `CLAUDE_ACP_SHIM_OUT` (else fail-closed) | operator-locked |
| `CLAUDE_ACP_SHIM_TRACE` | `off` | `on` = classification-only trace (`dir seq type[:subtype]`) — never frame content | operator-locked |
| `CLAUDE_ACP_SHIM_ROTATE_BYTES` | `104857600` (100 MiB) | JSONL rotation threshold in bytes | operator-locked |
| `CLAUDE_ACP_SHIM_RETAIN` | `8` | max files in the bounded drop-oldest rotation ring | operator-locked |

## Telemetry / 遥测

Content-free per-turn governance records. Source: [`src/pipeline/config.ts`](../../src/pipeline/config.ts). Full page: [Telemetry](telemetry.md). / 内容无关的逐轮治理记录。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_TELEMETRY` | `server` | `off` · `server` (ws/http only) · `all` (incl. stdio). Runs only once a sink endpoint is set (operator opt-in); no endpoint → boots telemetry-free | operator-locked |
| `CLAUDE_ACP_TELEMETRY_SINK` | `otlp` | `otlp` (OTEL metrics + OTLP log) or `http` (NDJSON POST) | operator-locked |
| `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` | *(unset)* | OTLP endpoint — used when `SINK=otlp`. HTTPS-required unless `ALLOW_INSECURE=1`; present-but-invalid **fails closed** at startup | operator-locked |
| `CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT` | *(unset)* | HTTP/NDJSON endpoint — used when `SINK=http`. Same HTTPS/validation rules | operator-locked |
| `CLAUDE_ACP_TELEMETRY_HEADERS` | *(empty)* | static export headers, `k=v,k=v` (bearer/tenant) sent with every export | operator-locked |
| `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE` | `0` | set `1` to permit a cleartext `http://` sink endpoint on a trusted network | operator-locked |
| `CLAUDE_ACP_TELEMETRY_BUFFER_MAX` | `1000` | ring-buffer cap; on overflow the oldest record is dropped + counted (fail-open — a dead collector never blocks a turn) | operator-locked |

## Web search / 联网搜索

The built-in `web_search` tool (no Anthropic-billed server tool). Source: [`src/websearch/config.ts`](../../src/websearch/config.ts). Full page: [Web search](web-search.md). / 内置 `web_search` 工具（不开通 Anthropic 计费的服务器工具）。

| var | default | meaning | scope |
|---|---|---|---|
| `CLAUDE_ACP_WEB_SEARCH` | `off` | `off` · `builtin` (in-process tool) · `external` (forward your own search MCP). An unknown value **fails closed** at startup (a typo won't silently disable it) | operator-locked |
| `CLAUDE_ACP_WEB_SEARCH_PROVIDER` | `duckduckgo` | builtin provider: `duckduckgo` (keyless) · `tavily` · `brave`. An unknown value fails closed | operator-locked |
| `CLAUDE_ACP_WEB_SEARCH_API_KEY` | *(unset)* | required for `tavily`/`brave` (fails closed if missing); env-only, never logged, never on the ACP wire | operator-locked |
| `CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS` | `5` | default result cap (the model may request 1–20 per call; also clamped 1..20 by the tool) | operator-locked |
| `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` | `10000` | per-search timeout (AbortController-bounded — a stalled fetch can't hang the turn) | operator-locked |
| `CLAUDE_ACP_WEB_SEARCH_MCP` | *(unset)* | `external` mode: a JSON MCP server spec (`{command,args,env}` or `{url}`) forwarded verbatim. **Required** when `WEB_SEARCH=external` | operator-locked |

---

## Related non-`CLAUDE_ACP_*` env / 相关的非 `CLAUDE_ACP_*` 环境变量

These are read by the `claude` CLI / the standalone shim bin, not by the adapter's own config, but matter operationally: / 这些由 `claude` CLI / 独立 shim bin 读取，而非适配器自身配置，但运维上相关：

- `CLAUDE_CONFIG_DIR` — where `claude` keeps auth/history/transcripts. The per-session isolation above **sets** this per session; unset it defaults to the CLI's own default (`~/.claude`). / `claude` 存放鉴权/历史/transcript 之处。上面的逐会话隔离**设置**它；未设时用 CLI 自身默认（`~/.claude`）。
- `CLAUDE_CODE_EXECUTABLE` — point it at `bin/claude-acp-shim` to wire the standalone below-SDK tap under a *stock* adapter. See [Below-SDK tap](below-sdk-tap.md). / 指向 `bin/claude-acp-shim` 以在**官方**适配器下接入独立抓取。
- `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE` — the intercom namespace the per-session prefix above sets. / 上面逐会话前缀所设的 intercom 命名空间。

## See also / 另见

- Design docs per family: server [`../ws-http-server-design.md`](../ws-http-server-design.md) · telemetry [`../governance-pipeline-telemetry-design.md`](../governance-pipeline-telemetry-design.md) · shim [`../form-b-shim-design.md`](../form-b-shim-design.md) · web search [`../web-search-tool-design.md`](../web-search-tool-design.md) · backends [`../managed-agents-and-acp.md`](../managed-agents-and-acp.md).
- Governance / config-safety rationale: [`../spec.md`](../spec.md) §6–7.
