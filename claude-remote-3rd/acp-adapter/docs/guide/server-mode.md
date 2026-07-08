# Server mode (WS / HTTP) / 服务器模式（WS / HTTP）

**Purpose:** run the SAME engine as a long-lived listener serving many ACP connections over WebSocket and streamable-HTTP/SSE, instead of one stdio subprocess per client. / **目的：** 把与 stdio 相同的引擎跑成一个长驻监听器，经 WebSocket 与可流式 HTTP/SSE 同时服务多条 ACP 连接，而非每客户端一个 stdio 子进程。

**When to use:** remote/hosted editors, or several clients against one running agent. The wire semantics are identical across all three transports (stdio · ws · http), asserted by the 3-transport parity suite — so a client's turn behaves the same whichever transport it uses. For a single local editor, [Agent mode](agent-mode.md) is simpler (no port/auth). / **何时用：** 远程/托管编辑器，或多个客户端连向同一个运行中的智能体。三种传输（stdio · ws · http）的线上语义完全一致，由三传输一致性套件断言。单个本地编辑器用 [Agent mode](agent-mode.md) 更简单（无端口/鉴权）。

## Minimal runnable example / 最简可运行示例

```sh
CLAUDE_ACP_MODE=server \
CLAUDE_ACP_PORT=8788 \
CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32) \
bunx claude-acp
```

Clients connect with the SDK's own transports — `createWebSocketStream("ws://…")` or `createHttpStream("http://…")` — sending `Authorization: Bearer <token>` on every request. On start the server logs a one-line summary to stderr: `listening on <host>:<port> (auth: bearer; maxSessions: 8; idleTtlMs: 1800000; telemetry: off)`. / 客户端用 SDK 自带传输连接——`createWebSocketStream("ws://…")` 或 `createHttpStream("http://…")`——每个请求带 `Authorization: Bearer <token>`。启动时服务器向 stderr 打一行摘要。

## Bind: PORT / HOST / 绑定：PORT / HOST

`CLAUDE_ACP_PORT` is **required** (startup fails closed without a valid `1..65535`). `CLAUDE_ACP_HOST` defaults to `127.0.0.1` (**loopback**). A non-loopback bind is a browser-reachable surface that drives real `claude` tool execution — it is an explicit opt-in that additionally **requires** a bearer token (and you should front it with a reverse proxy + `wss://`). / `CLAUDE_ACP_PORT` **必需**（无有效 `1..65535` 则启动 fail-closed）。`CLAUDE_ACP_HOST` 默认 `127.0.0.1`（**回环**）。非回环绑定是浏览器可达、能驱动真实 `claude` 工具执行的面——须显式选择启用，且**额外要求** bearer token（并应以反向代理 + `wss://` 前置）。

## Bearer auth (fail-closed) / Bearer 鉴权（fail-closed）

Auth is checked at the `Bun.serve` entry, **before** the request reaches the SDK, via a constant-time compare of `Authorization: Bearer <token>` against `CLAUDE_ACP_AUTH_TOKEN`. / 鉴权在 `Bun.serve` 入口检查，**先于**请求到达 SDK，对 `Authorization: Bearer <token>` 与 `CLAUDE_ACP_AUTH_TOKEN` 做常量时间比较。

- **Server mode fails closed without a token** — startup refuses unless you set the token, or set `CLAUDE_ACP_ALLOW_NO_AUTH=1` to bypass on a trusted loopback network (an unauthenticated port drives real `claude` tool execution — a local-privilege-escalation surface). / **无 token 则服务器模式 fail-closed**——启动会拒绝，除非你设了 token，或设 `CLAUDE_ACP_ALLOW_NO_AUTH=1` 在可信回环网络上绕过。
- **A non-loopback bind requires a token regardless** — `ALLOW_NO_AUTH` does not lift that. / **非回环绑定无论如何都要 token**——`ALLOW_NO_AUTH` 不放宽这点。
- Bad/missing bearer → `401`; the reject reason never leaks a token oracle. / 错/缺 bearer → `401`；拒绝原因绝不泄漏 token 信息。

## Origin / Host allowlist / Origin / Host 白名单

`CLAUDE_ACP_ALLOWED_ORIGINS` (comma-separated) is a **DNS-rebinding defense**: a browser attaches an `Origin` header, so a request whose `Origin` is present-but-unlisted is rejected `403`. A non-browser client (Zed, curl, the SDK) sends **no** `Origin` and always passes this gate (the bearer token is the real guard for them). / `CLAUDE_ACP_ALLOWED_ORIGINS`（逗号分隔）是**防 DNS 重绑定**：浏览器会带 `Origin` 头，因此 `Origin` 存在但不在白名单的请求被 `403` 拒绝。非浏览器客户端（Zed、curl、SDK）**不带** `Origin`，总是通过此门（对它们 bearer token 才是真正的守卫）。

> **Accuracy note:** the `Host` header is captured by the auth layer but **not yet enforced** — the allowlist is **Origin-only** today (`src/server/auth.ts`). / **准确性说明：** `Host` 头已被鉴权层捕获但**尚未强制**——白名单当前**只针对 Origin**。

## Session pool / 会话池

- `CLAUDE_ACP_MAX_SESSIONS` (default `8`) is a **global ceiling** on concurrent `claude` subprocesses across all connections. At capacity, admitting a new session LRU-evicts an idle one (bounds the WSL orphan-accumulation crash vector). / 全局并发 `claude` 子进程上限（默认 `8`）；满载时新会话会 LRU 驱逐一个空闲会话。
- `CLAUDE_ACP_SESSION_IDLE_TTL_MS` (default `1800000` = 30 min) tears down a session idle this long, reclaiming its subprocess; `0` disables idle eviction. / 会话空闲达此时长即被拆除、回收子进程（默认 30 分钟）；`0` 禁用空闲驱逐。

A session is marked active by **span** (not per-prompt), so under a steer where two prompts run concurrently the first to finish won't mark the session idle while the other turn is still in flight. / 会话按**跨度**标记为活跃（非逐 prompt），因此在两 prompt 并发的 steer 下，先完成者不会在另一轮仍在飞时把会话标记为空闲。

## Single-owner + reconnect / 单属主 + 重连

Each connection gets its **own** sessions, disposed when it closes. A per-`sessionId` **single-owner lock** prevents two connections resuming one transcript into two subprocesses: a second connection claiming a live id is rejected `session … is in use on another connection`. / 每条连接拥有**自己**的会话，关闭即销毁。按 `sessionId` 的**单属主锁**防止两条连接把同一份 transcript 恢复成两个子进程：第二条连接认领活 id 会被拒。

**Reconnect** = a fresh connection + `session/load` (or `session/resume`): state replays from the on-disk transcript — no model re-run for `load` (history replays as `session/update` notifications). This is also how a client recovers after an idle eviction. / **重连** = 一条新连接 + `session/load`（或 `session/resume`）：状态从磁盘 transcript 回放——`load` 无需模型重跑（历史以 `session/update` 通知回放）。这也是客户端在空闲驱逐后恢复的方式。

## TLS via reverse proxy / 经反向代理的 TLS

The server speaks plain `ws://`/`http://` and defers TLS to a **reverse proxy** (terminate `wss://`/`https://` at nginx/Caddy/Cloudflare, forward to the loopback port). This is safe **only because** of the loopback default — never expose the raw port. See [Security & operations](security-and-operations.md) for the production checklist. / 服务器说明文 `ws://`/`http://`，把 TLS 交给**反向代理**（在 nginx/Caddy/Cloudflare 终结 `wss://`/`https://`，转发到回环端口）。这**唯因**默认回环才安全——绝不直接暴露裸端口。生产清单见 [Security & operations](security-and-operations.md)。

## Client `_meta` privilege fields ignored / 客户端 `_meta` 特权字段被忽略

In server mode, client-set `_meta.claudeCode.options` privilege fields (`env` / `hooks` / `mcpServers`) are **ignored** — a tenant cannot inject env, hooks, or MCP servers into a shared server. / 服务器模式下，客户端设置的 `_meta.claudeCode.options` 特权字段（`env` / `hooks` / `mcpServers`）被**忽略**——租户无法向共享服务器注入 env、hooks 或 MCP 服务器。

## Gotchas / 陷阱

- **Transport mislabel (known limitation):** the server serves both WS and streamable-HTTP through one factory, and the SDK doesn't expose which transport a connection used — so telemetry stamps `transport:"ws"` for **every** server-mode turn, mislabeling HTTP/SSE clients. Deferred follow-up. / **传输误标（已知限制）：** 服务器经同一工厂服务 WS 与可流式 HTTP，SDK 不暴露连接用的哪种传输——因此遥测把**每个**服务器模式轮次标为 `transport:"ws"`，误标 HTTP/SSE 客户端。已推迟。
- **SSE idle timeout:** streamable-HTTP holds a long-lived SSE GET open; the server ships an `idleTimeout` above the SDK's keep-alive so Bun doesn't reap a quiet-but-live stream. / **SSE 空闲超时：** 可流式 HTTP 保持长驻 SSE GET；服务器设的 `idleTimeout` 高于 SDK 的 keep-alive，使 Bun 不会回收安静但仍活的流。
- **Env vars are launch-time / operator-locked** — you can't change `MAX_SESSIONS`, auth, etc. per connection. / **环境变量在启动时读、operator-locked**——不能逐连接改 `MAX_SESSIONS`、鉴权等。

## Env vars in play / 涉及的环境变量

`CLAUDE_ACP_MODE`, `_HOST`, `_PORT`, `_AUTH_TOKEN`, `_ALLOW_NO_AUTH`, `_ALLOWED_ORIGINS`, `_MAX_SESSIONS`, `_SESSION_IDLE_TTL_MS`, plus session isolation (`_SESSION_CONFIG_DIR_BASE`, `_SESSION_NAMESPACE_PREFIX`) and telemetry (`_TELEMETRY*`). Exact defaults & scope: [Configuration reference](configuration.md). / 精确默认与作用域见 [Configuration reference](configuration.md)。

## See also / 另见

- Design + rationale: [`../ws-http-server-design.md`](../ws-http-server-design.md); phased plan + as-built (§7): [`../ws-http-server-plan.md`](../ws-http-server-plan.md).
- [Security & operations](security-and-operations.md) — posture, session isolation, production checklist.
- [Agent mode (stdio)](agent-mode.md) — the single-connection sibling.
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var.
