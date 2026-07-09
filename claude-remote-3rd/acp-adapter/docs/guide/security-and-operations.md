# Security & operations / 安全与运维

**Purpose:** the security posture, session isolation, the operator-locked vs client-overridable config split, orphan-subprocess reaping, and a production checklist for running the server safely. / **目的：** 安全态势、会话隔离、operator-locked 与 client-overridable 的配置拆分、孤儿子进程回收，以及安全运行服务器的生产清单。

**When to use:** before exposing [Server mode](server-mode.md) beyond a single trusted machine, or whenever you need to reason about what a connected client can and cannot control. / **何时用：** 在把 [Server mode](server-mode.md) 暴露到单台可信机器之外前，或任何你需要推断「连接进来的客户端能/不能控制什么」时。

## Security posture / 安全态势

The adapter drives **real `claude` tool execution**, so a reachable, unauthenticated endpoint is a code-execution surface. The defenses (server mode): / 适配器驱动**真实的 `claude` 工具执行**，因此一个可达、未鉴权的端点就是代码执行面。防线（服务器模式）：

- **Loopback-default bind.** `CLAUDE_ACP_HOST=127.0.0.1` by default; a non-loopback bind is an explicit opt-in that additionally requires a bearer token. / 默认绑定回环；非回环绑定须显式选择启用且额外要求 bearer token。
- **Bearer required, fail-closed.** Server mode refuses to start without `CLAUDE_ACP_AUTH_TOKEN` unless `CLAUDE_ACP_ALLOW_NO_AUTH=1` (trusted-loopback escape hatch). Auth is a constant-time compare at the entry, **before** the SDK. / 强制 bearer、fail-closed；除非 `ALLOW_NO_AUTH=1`（可信回环逃生口），否则无 token 拒绝启动。鉴权在入口做常量时间比较，先于 SDK。
- **Origin allowlist (DNS-rebinding defense).** `CLAUDE_ACP_ALLOWED_ORIGINS` rejects a browser page whose `Origin` isn't listed; a client with no `Origin` (Zed/curl/SDK) passes. **Host is captured but not yet enforced** — Origin-only today. / Origin 白名单防 DNS 重绑定；`Host` 已捕获但**尚未强制**（当前只 Origin）。
- **TLS deferred to a reverse proxy.** The server speaks plain `ws://`/`http://`; terminate `wss://`/`https://` at nginx/Caddy/Cloudflare and forward to the loopback port. Safe **only because** of the loopback default. / TLS 交给反向代理；唯因默认回环才安全。
- **Fail-closed misconfig at startup.** An invalid port, an enabled-but-misconfigured telemetry sink (missing/invalid endpoint, cleartext without opt-in), or a typo'd web-search mode/provider all **refuse to start** (exit 2) rather than silently degrade. / 启动时 fail-closed：无效端口、启用但配错的遥测 sink、拼错的联网搜索模式/服务商都**拒绝启动**（exit 2），而非静默降级。

## Session isolation / 会话隔离

In server mode a single process serves many sessions/tenants. Two per-session sandboxes keep them from bleeding into each other (both operator-locked, both no-ops in stdio which inherits the process env): / 服务器模式下单进程服务多会话/租户。两个逐会话沙箱防止相互串扰（都是 operator-locked，在继承进程环境的 stdio 下都是 no-op）：

- **`CLAUDE_ACP_SESSION_CONFIG_DIR_BASE`** → the manager sets `CLAUDE_CONFIG_DIR=<base>/<sessionId>` per session, so each session's `claude` gets its **own** auth/history/transcripts directory. / 管理器逐会话设 `CLAUDE_CONFIG_DIR=<base>/<sessionId>`，每会话的 `claude` 得到**独立**的鉴权/历史/transcript 目录。
- **`CLAUDE_ACP_SESSION_NAMESPACE_PREFIX`** → the manager sets `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=<prefix>-<sessionId>`, giving each session its own intercom namespace. / 管理器逐会话设 `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=<prefix>-<sessionId>`，每会话独立 intercom 命名空间。

The per-session env is built by `makeEnvForSession` (`src/frontend/server.ts`): it clones `process.env` and overlays only these two keys, so a session inherits the operator's environment plus its own isolation. When neither var is set, sessions share the process env (behavior-preserving). / 逐会话环境由 `makeEnvForSession` 构建：克隆 `process.env` 并只覆盖这两个键。两者都未设时会话共享进程环境（保持行为）。

## Operator-locked vs client-overridable config / operator-locked 与 client-overridable 配置

The trust split is the core of the config-safety model: / 信任拆分是配置安全模型的核心：

- **Operator-locked** — every `CLAUDE_ACP_*` env var. Set at launch by the operator; a connected client can **never** flip it. The security-sensitive families enforce this explicitly: the engine **strips** any client-supplied `CLAUDE_ACP_SHIM*` before reading it, and telemetry/web-search are env-only by design (a tenant must not silence its own audit trail or open web egress). / **operator-locked**——每个 `CLAUDE_ACP_*` 环境变量。由 operator 在启动时设定；连接的客户端**绝不能**翻转。安全敏感家族显式强制：引擎在读取前**剥离**客户端提供的任何 `CLAUDE_ACP_SHIM*`；遥测/联网搜索按设计仅经 env。
- **Client-overridable** — the per-turn/session knobs on the ACP surface: model selection via `session/set_config_option` ("model" → setModel), and `_meta.claudeCode` request extras. These are **not** env vars. / **client-overridable**——ACP 面上的逐轮/逐会话开关：经 `session/set_config_option`（「model」→ setModel）的模型选择，以及 `_meta.claudeCode` 请求附加项。它们**不是**环境变量。
- **Ignored in server mode** — client-set `_meta.claudeCode.options` privilege fields (`env` / `hooks` / `mcpServers`) are dropped, so a tenant can't inject environment, hooks, or MCP servers into a shared server. / **服务器模式下被忽略**——客户端设置的 `_meta.claudeCode.options` 特权字段（`env` / `hooks` / `mcpServers`）被丢弃。

See [Configuration reference](configuration.md) for the per-var scope tags, and [Capabilities](capabilities.md) for the client-overridable surface. / 逐变量作用域标签见 [Configuration reference](configuration.md)，client-overridable 面见 [Capabilities](capabilities.md)。

## Orphan-subprocess reaping / 孤儿子进程回收

Each `claude` is a spawned subprocess; on WSL especially, orphaned subprocesses accumulate into a crash vector. The adapter bounds and reaps them at several layers: / 每个 `claude` 都是派生子进程；尤其在 WSL 上，孤儿子进程会累积成崩溃向量。适配器在多层限制并回收：

- **Connection close → dispose.** When an ACP connection closes, `dispose()` tears down every live session (aborts subprocesses, ends inputs). Required for the server (else a closed connection leaks its sessions' subprocesses); best-effort, failures logged to stderr. / 连接关闭 → `dispose()` 拆除每个活会话。服务器必需；尽力而为，失败记 stderr。
- **Global ceiling + LRU eviction.** `CLAUDE_ACP_MAX_SESSIONS` (default `8`) caps concurrent subprocesses; at capacity an idle session is evicted. / 全局上限 + LRU 驱逐（默认 `8`）。
- **Idle eviction.** `CLAUDE_ACP_SESSION_IDLE_TTL_MS` (default 30 min) reclaims a vanished/long-idle client's subprocess; a reconnect re-loads via `session/load`. / 空闲驱逐（默认 30 分钟）回收消失/久闲客户端的子进程；重连经 `session/load` 重载。
- **Standalone shim reaping.** The `bin/claude-acp-shim` bin forwards `SIGTERM`/`SIGINT`/`SIGHUP`, exits on child exit, and treats stdin-EOF as shutdown — so it never orphans the real `claude`. See [Below-SDK tap](below-sdk-tap.md). / 独立 shim bin 转发信号、随子退出而退出、stdin-EOF 即关停。

## Production checklist / 生产清单

Before exposing the server beyond a single trusted machine: / 在把服务器暴露到单台可信机器之外前：

- [ ] `CLAUDE_ACP_AUTH_TOKEN` set to a strong random token (`openssl rand -hex 32`); **do not** use `ALLOW_NO_AUTH` off-loopback. / 设强随机 token；回环外**不用** `ALLOW_NO_AUTH`。
- [ ] Keep `CLAUDE_ACP_HOST=127.0.0.1` and front with a reverse proxy terminating `wss://`/`https://`. / 保持回环绑定，用反向代理终结 TLS。
- [ ] Set `CLAUDE_ACP_ALLOWED_ORIGINS` to your editor/web origin(s) if any browser client connects. / 若有浏览器客户端，设 Origin 白名单。
- [ ] Isolate tenants: set `CLAUDE_ACP_SESSION_CONFIG_DIR_BASE` (and `_NAMESPACE_PREFIX`) so sessions don't share auth/history. / 隔离租户：设 config-dir base（与 namespace 前缀）。
- [ ] Size `CLAUDE_ACP_MAX_SESSIONS` to your host, and keep idle-TTL non-zero to reclaim orphans. / 按主机调 max-sessions，保持 idle-TTL 非零。
- [ ] If telemetry is enabled, point it at an **HTTPS** sink (or set `_ALLOW_INSECURE=1` only on a trusted network); a misconfig fails closed at startup. / 若启用遥测，指向 HTTPS sink；配错启动即 fail-closed。
- [ ] For the below-SDK shim: leave `CLAUDE_ACP_SHIM_CAPTURE` off unless you accept content capture; capture files are `0600`/`O_NOFOLLOW`, in a private (not group/other-writable) dir. / shim：除非接受内容抓取，否则 `CLAUDE_ACP_SHIM_CAPTURE` 保持关闭；抓取文件 `0600`/`O_NOFOLLOW`。
- [ ] Web search from a datacenter IP: use `tavily`/`brave` with a key (keyless DuckDuckGo is often blocked off residential IPs). / 数据中心 IP 的联网搜索：用带 key 的 `tavily`/`brave`。

## See also / 另见

- Governance / config-safety / security rationale: [`../overview-spec.md`](../overview-spec.md) §6–7.
- Server design: [`../ws-http-server/design.md`](../ws-http-server/design.md).
- [Server mode](server-mode.md) · [Configuration reference](configuration.md) · [Telemetry](telemetry.md) · [Below-SDK tap](below-sdk-tap.md).
