# claude-acp — enhanced ACP agent/server for Claude / 面向 Claude 的增强型 ACP 智能体/服务器

A fully-featured **Agent Client Protocol** agent that drives Claude Code, built to be *richer and more faithful* than the official lossy adapter — surfacing the Claude-specific information (cost, cache tokens, per-model usage, dropped `system` subtypes, hook lifecycle, subagent reasoning, …) that the stock `@agentclientprotocol/claude-agent-acp` discards, while staying ACP-compatible for neutral clients via `_meta`.

一个功能完备的 **Agent Client Protocol（ACP）** 智能体，驱动 Claude Code，力求比官方那个有损适配器**更丰富、更忠实**——把官方 `@agentclientprotocol/claude-agent-acp` 丢弃的 Claude 专有信息（成本、缓存 token、按模型用量、被丢弃的 `system` 子类型、钩子生命周期、子智能体推理……）重新呈现出来，同时通过 `_meta` 对中立客户端保持 ACP 兼容。

> **Status:** the faithful **v1 adapter** is feature-complete, and the **v2** surfaces — the multi-connection WS/HTTP server, governance telemetry, and the Form-B `CLAUDE_CODE_EXECUTABLE` stream-json shim — are in. Everything it does (the `_meta` enrichment, the transports, the execution backends, turn control, web search, the below-SDK tap) is described section by section below. The remaining v2 work is the deeper governance tiers (permission policy / budget / redaction — the Form-B capture ships with enforce-ready seams those later fill). Stage roadmap: [`docs/ROADMAP.md`](docs/ROADMAP.md); dated delivery history: [`docs/CHANGELOG.md`](docs/CHANGELOG.md).

> **状态：** 忠实的 **v1 适配器**功能完备，**v2** 的三个面——多连接 WS/HTTP 服务器、治理遥测，以及 Form-B 的 `CLAUDE_CODE_EXECUTABLE` stream-json shim——也已具备。它所做的一切（`_meta` 增强信息、各种传输、执行后端、轮次控制、联网搜索、below-SDK 抓取）都由下文逐节描述。v2 尚余的是更深的治理层（权限策略/预算/脱敏——Form-B 抓取已带 enforce-ready 接缝，供其后续填充）。阶段路线图见 [`docs/ROADMAP.md`](docs/ROADMAP.md)；带日期的交付历史见 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)。

## Why / 为什么

The official adapter is a *lowest-common-denominator* translator (see [`docs/official-adapter-analysis.md`](docs/official-adapter-analysis.md)): correct ACP, but it no-ops a set of Claude-specific richness classes (one `// Todo: process via status api` comment covers 5 of them; others are uncommented no-ops). Our reverse-engineering of the Agent-SDK↔binary protocol tells us *exactly* what is dropped, which parts are recoverable from the local wire, and how to encode them. The fix is a **fork of the stock mapping core** (wrapping can't fix native fields like the gated cost). Two seams the official code leaves open also enable the v2 directions:

官方适配器是个**最小公约数**翻译器（见 [`docs/official-adapter-analysis.md`](docs/official-adapter-analysis.md)）：ACP 本身是对的，但它把一批 Claude 专有的富信息类当作 no-op 丢弃（一句 `// Todo: process via status api` 注释就盖过其中 5 类；另有几类是无注释的 no-op）。我们对 Agent-SDK↔二进制协议的逆向**精确地**告诉我们哪些被丢、哪些能从本地线上恢复、以及如何编码。修复之道是 **fork 官方映射内核**（包裹式封装修不了被门控的成本这类原生字段）。官方代码留下的两个接缝也让 v2 的方向成为可能：

- it spawns the binary via `pathToClaudeCodeExecutable: $CLAUDE_CODE_EXECUTABLE ?? claudeCliPath()` → a **stream-json shim** can sit underneath it;
- it exports its internals as a library (`runAcp`, `ClaudeAcpAgent`, `toAcpNotifications`) and has an `emitRawSDKMessages` escape hatch + `_meta.claudeCode.options` passthrough → a **fork/extend** path is clean.

- 它经 `pathToClaudeCodeExecutable: $CLAUDE_CODE_EXECUTABLE ?? claudeCliPath()` 拉起二进制 → 一个 **stream-json shim** 可以垫在它下面；
- 它把内部件当库导出（`runAcp`、`ClaudeAcpAgent`、`toAcpNotifications`），还有 `emitRawSDKMessages` 逃生口 + `_meta.claudeCode.options` 透传 → 一条 **fork/扩展** 路径很干净。

See [`docs/overview-design.md`](docs/overview-design.md) for the two delivery forms (A: drop-in enriched agent / B: invisible `CLAUDE_CODE_EXECUTABLE` shim) and the recommended hybrid.

两种交付形态（A：即插即用的增强智能体/B：隐形的 `CLAUDE_CODE_EXECUTABLE` shim）以及推荐的混合方案见 [`docs/overview-design.md`](docs/overview-design.md)。

## Foundations (referenced, not duplicated) / 基础素材（引用，不重复）

The reverse-engineering this builds on lives in [`../../exp/cc-internals/`](../../exp/cc-internals/) (the RE archive — kept there, per separation of "research" vs "product"):

本项目所依赖的逆向工程成果存放在 [`../../exp/cc-internals/`](../../exp/cc-internals/)（RE 归档——按「研究」与「产品」分离原则留在那里）：

- [`../../exp/cc-internals/reports/agent-sdk-protocol.md`](../../exp/cc-internals/reports/agent-sdk-protocol.md) — the complete Agent-SDK↔binary stream-json wire protocol (data + control plane).
- [`../../exp/cc-internals/reports/acp-relationship.md`](../../exp/cc-internals/reports/acp-relationship.md) — how ACP relates to that protocol (concept mapping, the stacking architecture).
- [`../../exp/cc-internals/tools/proto-sniff.mjs`](../../exp/cc-internals/tools/proto-sniff.mjs), [`cli-proxy.mjs`](../../exp/cc-internals/tools/cli-proxy.mjs) — the stdio-tee/sniffer tools the shim form reuses.

- [`../../exp/cc-internals/reports/agent-sdk-protocol.md`](../../exp/cc-internals/reports/agent-sdk-protocol.md) — 完整的 Agent-SDK↔二进制 stream-json 线上协议（数据面 + 控制面）。
- [`../../exp/cc-internals/reports/acp-relationship.md`](../../exp/cc-internals/reports/acp-relationship.md) — ACP 与该协议的关系（概念映射、分层堆叠架构）。
- [`../../exp/cc-internals/tools/proto-sniff.mjs`](../../exp/cc-internals/tools/proto-sniff.mjs)、[`cli-proxy.mjs`](../../exp/cc-internals/tools/cli-proxy.mjs) — shim 形态复用的 stdio-tee/嗅探工具。

Reference material (local-only, git-ignored): the official adapter source in `../../refs/claude-agent-acp/` and the binary extract in `../../refs/claude-code-2.1.175/`.

参考素材（仅本地、被 git 忽略）：官方适配器源码在 `../../refs/claude-agent-acp/`，二进制抽取件在 `../../refs/claude-code-2.1.175/`。

## Layout / 目录结构

```
docs/                            cross-cutting living docs (present tense):
  ROADMAP.md                     milestone status — what shipped, what's next
  CHANGELOG.md                   dated delivery timeline (which milestone/phase landed when, + commits)
  overview-plan.md               overall multi-stage implementation plan — the per-stage "how"
  deferred-backlog.md            optional follow-ups + future features + deferred sub-items
  overview-spec.md               overall product spec (what/why); overview-design.md = A/B/C forms design
  official-adapter-analysis.md   what the stock adapter maps & drops (the baseline we beat)
  enrichment-encoding.md         how rich Claude info maps onto ACP + _meta (the scheme & its losses)
  meta-schema-reference.md       the _meta.claudeCode payload contract
  managed-agents-and-acp.md      ACP ↔ Managed Agents (hosted backend, Form C) analysis
  implementation-prompts.md      paste-ready per-stage prompts for fresh sessions
  README.md                      docs conventions (roles · naming · ledger · archive)
  adr/                           architecture decision records (0001 = fork the mapping core)
  guide/                         categorized user guide (agent/server · backends · features · config)
  <feature>/                     per-feature cluster — design · plan · kickoff · spec · as-built · review:
    form-b-shim/  long-lived-query/  steering-setmodel/  web-search/  ws-http-server/
    governance/  rewind-fork/  structured-content/  dist-bundle/
poc/                             validating experiment (run stock adapter via ACP + shim)
src/                             implementation: index.ts (stdio entry) · serve.ts (ACP wiring) ·
                                 agent.ts (drives the SDK query() through the reducer) ·
                                 turn.ts (turn driver + canUseTool→request_permission) ·
                                 capabilities.ts (_meta.claudeCode.enhanced) · meta-schema.ts (the
                                 _meta.claudeCode payload contract) · reducer/ (the forked,
                                 deterministic SDK-message→ACP mapping core) · helper/ (typed
                                 reference client helper that decodes/renders the _meta) ·
                                 lib.ts (library barrel)
test/                            bun:test suite + the reusable TestAcpClient; test/fixtures/ golden corpus
exp/                             preserved PoCs (re-runnable; not shipped) — e.g. stage-3.2 native blocks
```

## Usage / 用法

> **Full usage guide → [`docs/guide/`](docs/guide/README.md)** — categorized how-to for every deployment shape (agent/server), backend (Local-SDK/Managed-Agents), feature (web search, below-SDK tap, telemetry, steering/rewind), plus a complete [`CLAUDE_ACP_*` configuration reference](docs/guide/configuration.md). This section is the quickstart; the guide is the depth.
>
> **完整用法指南 → [`docs/guide/`](docs/guide/README.md)** — 按类别介绍每种部署形态、后端、特性,以及完整的[`CLAUDE_ACP_*` 配置参考](docs/guide/configuration.md)。本节是快速上手,指南是细节。

Run the agent (a stdio ACP agent over Bun):

运行智能体（一个跑在 Bun 上的 stdio ACP 智能体）：

```sh
bunx claude-acp        # or, from a checkout: bun src/index.ts
```

Point any ACP client at that command. **Neutral clients (e.g. Zed)** need zero configuration beyond the command — configure it as the Claude agent and standard ACP works; the `_meta.claudeCode` enrichment is ignored harmlessly. Example Zed `settings.json`:

把任意 ACP 客户端指向该命令即可。**中立客户端（如 Zed）** 除了这条命令之外无需任何配置——把它配成 Claude 智能体，标准 ACP 就能工作；`_meta.claudeCode` 增强字段会被无害地忽略。Zed `settings.json` 示例：

```jsonc
{ "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"] } } }
```

### Portable single-file bundle / 便携单文件 bundle

`bun run build` emits a self-contained `dist/claude-acp.js` (~3 MB, all JS deps inlined) plus a node-runnable `dist/claude-acp-shim.mjs`. Copy `claude-acp.js` to any machine with Bun and run `bun claude-acp.js` — no npm install. It still drives a **separate native `claude` binary** (not bundleable): under Bun the SDK finds it via Bun's global install cache / auto-install, so a machine that has run `bun install` for this SDK (or has network) resolves `claude` automatically. When it can't (offline / pin a specific build), set `CLAUDE_CODE_EXECUTABLE=/path/to/claude` (an **exec sink** — operator-trusted config only). Details: [getting-started "Copy-and-run"](docs/guide/getting-started.md).

`bun run build` 产出自足的 `dist/claude-acp.js`（约 3 MB，内联全部 JS 依赖）加一个 node 可运行的 `dist/claude-acp-shim.mjs`。把 `claude-acp.js` 拷到任何装了 Bun 的机器 `bun claude-acp.js` 即可——免 npm install。它仍要驱动一个**独立的原生 `claude` 二进制**（无法打包）：在 Bun 下 SDK 经 Bun 全局安装缓存 / 自动安装找到它，所以 `bun install` 过本 SDK（或有网络）的机器会自动解析 `claude`。无法解析时（离线 / 钉住特定构建）设 `CLAUDE_CODE_EXECUTABLE=/path/to/claude`（一个 **exec sink**——仅限 operator 可信配置）。细节见 [getting-started「拷贝即跑」](docs/guide/getting-started.md)。

> **Publishing / 发布**: `dist/` is git-ignored and rebuilt by the `prepublishOnly` hook. `bun publish` may skip npm lifecycle scripts — publish with **`npm publish`** (which runs `prepublishOnly`) or run **`bun run build`** first, so the tarball's `dist/` is fresh. / `dist/` 被 git 忽略、由 `prepublishOnly` 钩子重建。`bun publish` 可能跳过 npm 生命周期脚本——用 **`npm publish`**（会跑 `prepublishOnly`）或先 **`bun run build`**，确保 tarball 里的 `dist/` 是新的。

### Server mode (WS / HTTP) — a listening, multi-connection agent / 服务器模式（WS / HTTP）——监听式的多连接智能体

By default the adapter is an **`agent`**: one stdio ACP connection per subprocess (the block above). Set `CLAUDE_ACP_MODE=server` to instead run a **long-lived listener** that serves the SAME engine over the SDK's WebSocket and streamable-HTTP/SSE transports, to many connections at once — for remote/hosted editors, or several clients against one running agent. The wire semantics are identical across all three transports (stdio · ws · http), asserted by the 3-transport parity suite.

默认情况下适配器是一个 **`agent`**：每个子进程一条 stdio ACP 连接（即上面那段）。设 `CLAUDE_ACP_MODE=server` 则改为运行一个**长驻监听器**，把**同一套**引擎经 SDK 的 WebSocket 与可流式 HTTP/SSE 传输同时对外服务给多条连接——用于远程/托管编辑器，或让多个客户端连向同一个运行中的智能体。三种传输（stdio · ws · http）的线上语义完全一致，由三传输一致性测试套件断言。

```sh
CLAUDE_ACP_MODE=server CLAUDE_ACP_PORT=8788 CLAUDE_ACP_AUTH_TOKEN=$(openssl rand -hex 32) bunx claude-acp
```

Clients connect with the SDK's own transports — `createWebSocketStream("ws://…")` or `createHttpStream("http://…")` — sending `Authorization: Bearer <token>` on every request.

客户端用 SDK 自带的传输连接——`createWebSocketStream("ws://…")` 或 `createHttpStream("http://…")`——并在每个请求上带 `Authorization: Bearer <token>`。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_MODE` | `agent` | `server` opens a WS/HTTP listener; `agent` is the stdio subprocess |
| `CLAUDE_ACP_HOST` | `127.0.0.1` | bind address. **Loopback by default**; a non-loopback bind is a browser-reachable code-execution surface and requires a bearer token (front it with a reverse proxy + `wss://`) |
| `CLAUDE_ACP_PORT` | — | TCP port (required in server mode) |
| `CLAUDE_ACP_AUTH_TOKEN` | — | bearer token required on every connection; checked at the entry **before** the SDK. Server mode **fails closed** without it |
| `CLAUDE_ACP_ALLOW_NO_AUTH` | `0` | set `1` to run with NO token on a trusted loopback network (escape hatch; an unauthenticated port drives real `claude` tool execution) |
| `CLAUDE_ACP_ALLOWED_ORIGINS` | — | comma-separated `Origin` allowlist — Host is captured but **not yet enforced** (defeats DNS-rebinding / a malicious web page POSTing to `localhost`) |
| `CLAUDE_ACP_MAX_SESSIONS` | `8` | global ceiling on concurrent `claude` subprocesses across all connections; at capacity an idle session is LRU-evicted |
| `CLAUDE_ACP_SESSION_IDLE_TTL_MS` | `1800000` (30 min) | tear down a session idle this long, reclaiming its subprocess (`0` disables). A reconnecting client re-materialises state via `session/load` |
| `CLAUDE_ACP_SESSION_CONFIG_DIR_BASE` | — | per-session `CLAUDE_CONFIG_DIR` isolation: `<base>/<sessionId>` (history/auth/transcripts isolated between sessions) |
| `CLAUDE_ACP_SESSION_NAMESPACE_PREFIX` | — | per-session intercom namespace: `<prefix>-<sessionId>` |
| `CLAUDE_ACP_TELEMETRY` | `server` | governance telemetry: `off` · `server` (ws/http only) · `all` (incl. stdio). Runs only once a sink endpoint is set (operator opt-in); a bare server/stdio with no endpoint boots telemetry-free |
| `CLAUDE_ACP_TELEMETRY_SINK` | `otlp` | `otlp` (OTEL metrics + OTLP log) or `http` (NDJSON POST). One content-free per-turn record; no prompt/tool-arg/assistant content ever leaves |
| `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` / `_HTTP_ENDPOINT` | — | sink endpoint (per `_SINK`). **HTTPS-required** unless `_ALLOW_INSECURE=1`; a present-but-invalid endpoint **fails closed** at startup |
| `CLAUDE_ACP_TELEMETRY_HEADERS` | — | static export headers, `k=v,k=v` (bearer/tenant) |
| `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE` | `0` | set `1` to permit a cleartext `http://` sink endpoint on a trusted network |
| `CLAUDE_ACP_TELEMETRY_BUFFER_MAX` | `1000` | ring-buffer cap; on overflow the oldest record is dropped + counted (fail-open — a dead collector never blocks a turn) |

**Security posture:** loopback-default bind · bearer required (fail-closed) · `Origin` allowlist (Host captured but not yet enforced) · TLS deferred to a reverse proxy (safe only because of the loopback default) · client-set `_meta.claudeCode.options` privilege fields (`env`/`hooks`/`mcpServers`) are ignored in server mode. **Lifecycle:** each connection gets its own sessions (disposed when it closes); a global subprocess ceiling with idle eviction bounds process count; a per-`sessionId` single-owner lock prevents two connections resuming one transcript into two subprocesses; **reconnect** = a fresh connection + `session/load` (state replays from the on-disk transcript). Design + rationale: [`docs/ws-http-server/design.md`](docs/ws-http-server/design.md); phased plan + as-built: [`docs/ws-http-server/plan.md`](docs/ws-http-server/plan.md). Governance telemetry (the `CLAUDE_ACP_TELEMETRY*` vars above): [`docs/governance/design.md`](docs/governance/design.md).

**安全态势：** 默认绑定回环 · 强制 bearer（fail-closed） · `Origin`/`Host` 白名单 · TLS 交给反向代理（唯因默认回环才安全） · 客户端设置的 `_meta.claudeCode.options` 特权字段（`env`/`hooks`/`mcpServers`）在服务器模式下被忽略。**生命周期：** 每条连接拥有自己的会话（连接关闭即销毁）；全局子进程上限配合空闲驱逐限制进程数；按 `sessionId` 的单属主锁防止两条连接把同一份 transcript 恢复成两个子进程；**重连** = 一条新连接 + `session/load`（状态从磁盘上的 transcript 回放）。设计 + 原理：[`docs/ws-http-server/design.md`](docs/ws-http-server/design.md)；分阶段计划 + as-built：[`docs/ws-http-server/plan.md`](docs/ws-http-server/plan.md)。治理遥测（上表的 `CLAUDE_ACP_TELEMETRY*` 变量）：[`docs/governance/design.md`](docs/governance/design.md)。

By default the agent drives a **local** `claude` (the Agent SDK in-process). No backend config is needed for normal use.

默认情况下智能体驱动一个**本地** `claude`（进程内的 Agent SDK）。常规使用无需任何后端配置。

### Web search (built-in `web_search` tool) / 联网搜索（内置 `web_search` 工具）

Give the model a real web-search capability WITHOUT provisioning Anthropic's first-party (Anthropic-billed) `web_search` server tool. Opt-in via env (works in **both** `agent`/stdio and `server` modes; `off` by default → zero behavior change). Results are delivered as **markdown text** — a markdown-capable ACP client typically renders `[title](url)` as a clickable link. Design + rationale: [`docs/web-search/design.md`](docs/web-search/design.md).

在**不**开通 Anthropic 第一方（Anthropic 计费）`web_search` 服务器工具的前提下，给模型一个真正的联网搜索能力。经环境变量选择启用（在 `agent`/stdio 与 `server` 两种模式下**都**有效；默认 `off` → 零行为变化）。结果以 **markdown 文本**交付——支持 markdown 的 ACP 客户端通常会把 `[title](url)` 渲染成可点击链接。设计 + 原理：[`docs/web-search/design.md`](docs/web-search/design.md)。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_WEB_SEARCH` | `off` | `off` · `builtin` (in-process tool) · `external` (forward your own search MCP). An **unknown value fails closed** at startup (a typo won't silently disable it) |
| `CLAUDE_ACP_WEB_SEARCH_PROVIDER` | `duckduckgo` | builtin provider: `duckduckgo` (keyless) · `tavily` · `brave` |
| `CLAUDE_ACP_WEB_SEARCH_API_KEY` | — | required for `tavily`/`brave` (fails closed if missing); read from env only, never logged, never on the ACP wire |
| `CLAUDE_ACP_WEB_SEARCH_MAX_RESULTS` | `5` | default result cap (the model may request 1–20 per call) |
| `CLAUDE_ACP_WEB_SEARCH_TIMEOUT_MS` | `10000` | per-search timeout (AbortController-bounded — a stalled fetch can't hang the turn) |
| `CLAUDE_ACP_WEB_SEARCH_MCP` | — | `external` mode: a JSON MCP server spec (`{command,args,env}` or `{url}`) forwarded verbatim |

**Provider reliability:** the keyless **DuckDuckGo** default is reliable from residential/local IPs (the adapter's primary stdio/Zed-on-a-dev-machine use) but is frequently rate-limited/blocked from **datacenter IPs** — a server/cloud deployment should set `CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily` or `brave` with a key. A blocked/failed search surfaces a clear "unavailable" message (never a silent empty). The tool call still flows through the client's normal `canUseTool` approval like any other tool.

**服务商可靠性：** 无密钥的 **DuckDuckGo** 默认项从住宅/本地 IP（适配器的主用场景：stdio/开发机上的 Zed）访问是可靠的，但从**数据中心 IP** 常被限流/封锁——服务器/云端部署应设 `CLAUDE_ACP_WEB_SEARCH_PROVIDER=tavily` 或 `brave` 并配密钥。被封锁/失败的搜索会给出清晰的「unavailable」提示（绝不是静默的空结果）。该工具调用仍像其它工具一样走客户端正常的 `canUseTool` 批准流程。

### Below-SDK stream-json tap (Form-B shim) / SDK 之下的 stream-json 抓取（Form-B shim）

Sit on the stream-json wire *between* the claude-agent-SDK and the real `claude`, observing every below-SDK frame (the control-plane handshake, `system:init`, tool IO, assistant deltas) that never surfaces at the ACP/SDK layer — for capture, audit, and (later, via enforce-ready seams) governance. Byte-exact passthrough is decoupled from decode: the wire is forwarded verbatim *before* any decode work, and a decode/capture fault is caught + counted, **never** reaching the wire. Two wirings, same tap:

坐在 claude-agent-SDK 与真实 `claude` 之间的 stream-json 线上，观察每一个 below-SDK 帧（控制面握手、`system:init`、工具 IO、助手增量）——这些帧在 ACP/SDK 层从不露面——用于抓取、审计，以及（其后经 enforce-ready 接缝的）治理。字节级透传与解码解耦：线上字节在任何解码工作**之前**就原样转发，解码/抓取故障会被捕获并计数，**绝不**触及线上。两种接线，同一套抓取：

- **Hybrid (in-process, recommended):** set `CLAUDE_ACP_SHIM=on` and the engine installs the tap as the SDK's `spawnClaudeCodeProcess` seam — no extra process, the engine sees every frame in-process. `off` (the default) returns the query options by identity → zero cost, byte-identical to today.
- **Standalone bin (`bin/claude-acp-shim`):** point `CLAUDE_CODE_EXECUTABLE` at the shim bin and it taps the same wire out-of-process (for governing a *stock* adapter, or any SDK-driven `claude`). It resolves the real `claude` via `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` → a trailing `-- <real>` → PATH; sanitizes the child env (drops `CLAUDE_CODE_EXECUTABLE`, forces `CLAUDE_ACP_SHIM=off`) so the child never re-launches the shim; and reaps orphans (SIGTERM/SIGINT/SIGHUP forwarded, exit-on-child-exit, stdin-EOF = shutdown).

- **混合（进程内，推荐）：** 设 `CLAUDE_ACP_SHIM=on`，引擎把抓取装进 SDK 的 `spawnClaudeCodeProcess` 接缝——不起额外进程，引擎在进程内看到每一帧。默认 `off` 时按 identity 返回查询选项 → 零成本、与今日字节一致。
- **独立 bin（`bin/claude-acp-shim`）：** 把 `CLAUDE_CODE_EXECUTABLE` 指向 shim bin，它在进程外抓取同一条线（用于治理**官方**适配器或任意 SDK 驱动的 `claude`）。它经 `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` → 尾随 `-- <real>` → PATH 解析真实 `claude`；净化子进程环境（删 `CLAUDE_CODE_EXECUTABLE`、强制 `CLAUDE_ACP_SHIM=off`）使子进程永不再拉起 shim；并回收孤儿（转发 SIGTERM/SIGINT/SIGHUP、随子进程退出而退出、stdin-EOF = 关停）。

| env | default | meaning |
|---|---|---|
| `CLAUDE_ACP_SHIM` | `off` | `on` = the engine auto-wires the in-process (hybrid) tap; `off` is byte-identical to today, zero cost |
| `CLAUDE_ACP_SHIM_REAL_EXECUTABLE` | — | real `claude` path — **standalone bin only** (the hybrid gets it from the SDK seam) |
| `CLAUDE_ACP_SHIM_OUT` | — | file/dir for the JSONL tap. Absent → no JSONL (an in-memory bounded ring only). Files written **`0600` unconditionally**; a group/other-writable parent dir is refused (fail-closed) |
| `CLAUDE_ACP_SHIM_CAPTURE` | `off` | **content capture, default-OFF.** `frames` includes the content-bearing `raw` (prompts, tool IO, assistant text) in each record — a loud opt-in warning fires. No loose truthiness: only the exact token `frames`. Requires `CLAUDE_ACP_SHIM_OUT` (else fail-closed) |
| `CLAUDE_ACP_SHIM_TRACE` | `off` | `on` = classification-only trace (`dir seq type[:subtype]`) — never frame content |
| `CLAUDE_ACP_SHIM_ROTATE_BYTES` | `104857600` (100 MiB) | JSONL rotation threshold in bytes |
| `CLAUDE_ACP_SHIM_RETAIN` | `8` | max files in the bounded drop-oldest rotation ring |

**Security posture:** content capture is **default-OFF** (metadata-only until the operator sets the exact `CLAUDE_ACP_SHIM_CAPTURE=frames` token, which fires a loud warning) — the JSONL otherwise carries only routing metadata (`dir`/`seq`/`frameType`/…), never prompts/tool-args/assistant text. Capture files are **`0600` unconditionally**, opened `O_NOFOLLOW` (a symlinked/hardlinked/group-or-other-accessible target is refused fail-closed), rotated into a **bounded** ring (never world-readable). The config is **operator-locked**: `CLAUDE_ACP_SHIM*` are the operator's values — a client's `_meta.claudeCode.options` can neither flip capture/output nor displace the tap (the strip is present + tested as a forward contract, inert until a client-options surface is wired). Diagnostics/error logs **never** contain frame `raw`. Design + rationale: [`docs/form-b-shim/design.md`](docs/form-b-shim/design.md); phased plan + as-built: [`docs/form-b-shim/plan.md`](docs/form-b-shim/plan.md). Proven **deterministically (free)** by Gate A's `CLAUDE_ACP_SHIM=on` stage in [`test/smoke.test.ts`](test/smoke.test.ts) (`bun test test/smoke.test.ts`) — the tap is claude-agnostic byte flow, so a faked turn asserts the below-SDK anchor frame in the JSONL sink + `end_turn`; the passthrough itself is separately covered by [`test/dist-smoke.test.ts`](test/dist-smoke.test.ts) + [`test/shim-main.test.ts`](test/shim-main.test.ts).

**安全态势：** 内容抓取**默认关闭**（在 operator 设定精确的 `CLAUDE_ACP_SHIM_CAPTURE=frames` 令牌——它会触发一条大声警告——之前只保留元数据）——否则 JSONL 只承载路由元数据（`dir`/`seq`/`frameType`/……），绝不含提示词/工具入参/助手文本。抓取文件**无条件 `0600`**，以 `O_NOFOLLOW` 打开（软链/硬链/组或其他可访问的目标一律 fail-closed 拒绝），滚动进**有界**环（永不 world-readable）。配置**由 operator 锁定**：`CLAUDE_ACP_SHIM*` 是 operator 的值——客户端的 `_meta.claudeCode.options` 既不能翻转抓取/输出，也不能顶替抓取（该剥离作为前向契约已就位并有测试，在客户端选项面接线之前处于惰性）。诊断/错误日志**绝不**含帧 `raw`。设计 + 原理：[`docs/form-b-shim/design.md`](docs/form-b-shim/design.md)；分阶段计划 + as-built：[`docs/form-b-shim/plan.md`](docs/form-b-shim/plan.md)。由 Gate A 的 `CLAUDE_ACP_SHIM=on` 阶段在 [`test/smoke.test.ts`](test/smoke.test.ts) 中**确定性（免费）**证明（`bun test test/smoke.test.ts`）——tap 是与 claude 无关的字节流，故一次伪造回合即可断言 JSONL sink 中的 below-SDK 锚点帧 + `end_turn`；透传本身另由 [`test/dist-smoke.test.ts`](test/dist-smoke.test.ts) + [`test/shim-main.test.ts`](test/shim-main.test.ts) 覆盖。

### Running against a Managed-Agents backend (Form C) / 对接 Managed-Agents 后端运行（Form C）

The same agent can execute through a self-hosted **Managed Agents `/v1/sessions`** backend (e.g. [`../managed-agents-api/`](../managed-agents-api/)) instead of the local Agent SDK — see [`docs/managed-agents-and-acp.md`](docs/managed-agents-and-acp.md) and ADR-021 ([`../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../docs/decisions/2026-06-30-form-c-mcp-scope.md)).

同一个智能体可以改为经一个自托管的 **Managed Agents `/v1/sessions`** 后端（如 [`../managed-agents-api/`](../managed-agents-api/)）执行，而非本地 Agent SDK——见 [`docs/managed-agents-and-acp.md`](docs/managed-agents-and-acp.md) 与 ADR-021（[`../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../docs/decisions/2026-06-30-form-c-mcp-scope.md)）。

1. Start the backend (it serves `:8787`, backed by a real local `claude`):
   ```sh
   cd ../managed-agents-api && bun install && bun run start
   ```
2. Point the agent at it via env, then launch as usual:

   | env | default | meaning |
   |---|---|---|
   | `CLAUDE_ACP_BACKEND` | `local` | set to `managed-agents` to use the MA backend |
   | `CLAUDE_ACP_MA_BASE_URL` | — | the MA backend base URL, e.g. `http://localhost:8787` (required for `managed-agents`) |
   | `CLAUDE_ACP_API_KEY` | `sk-acp` | `x-api-key` sent to the backend (no-op'd by the local impersonator) |
   | `CLAUDE_ACP_BETA` | `managed-agents-2026-04-01` | `anthropic-beta` header |

   ```sh
   CLAUDE_ACP_BACKEND=managed-agents CLAUDE_ACP_MA_BASE_URL=http://localhost:8787 bunx claude-acp
   ```
   Or in the editor config (Zed):
   ```jsonc
   { "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"],
       "env": { "CLAUDE_ACP_BACKEND": "managed-agents", "CLAUDE_ACP_MA_BASE_URL": "http://localhost:8787" } } } }
   ```

以上步骤：① 启动后端（它监听 `:8787`，背后是一个真实的本地 `claude`）；② 经环境变量把智能体指向它，再照常启动（后端 URL 用 `CLAUDE_ACP_MA_BASE_URL`，`CLAUDE_ACP_BACKEND=managed-agents` 切换到 MA 后端），命令行或编辑器（Zed）配置如上。

Tool permissions (`session/request_permission`) and the editor's **fs** capability (surfaced to the agent as curated `editor_read_file`/`editor_write_file` custom tools) work over the MA backend; the full stack (editor → ACP → adapter → managed-agents-api → real claude) is exercised by **Gate B** [`test/ma-e2e.test.ts`](test/ma-e2e.test.ts) (`bun test test/ma-e2e.test.ts` for the free fake-claude stack; `RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` for the real-claude write + custom-tool round-trip). `fork` and full `loadSession` history replay are not supported on the MA backend; raw `mcpServers` are intentionally not consumed (ADR-022).

工具权限（`session/request_permission`）与编辑器的 **fs** 能力（以精挑过的 `editor_read_file`/`editor_write_file` 自定义工具形式暴露给智能体）在 MA 后端上都能工作；整条栈（编辑器 → ACP → 适配器 → managed-agents-api → 真实 claude）由 **Gate B** [`test/ma-e2e.test.ts`](test/ma-e2e.test.ts) 走通（`bun test test/ma-e2e.test.ts` 跑免费的 fake-claude 全栈；`RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` 跑真 claude 写入 + 自定义工具往返）。MA 后端不支持 `fork` 和完整的 `loadSession` 历史回放；原始 `mcpServers` 被有意不消费（ADR-022）。

**Enhanced clients** opt into the enrichment by reading `agentCapabilities._meta.claudeCode.enhanced` and using the bundled reference helper:

**增强客户端**通过读取 `agentCapabilities._meta.claudeCode.enhanced` 并使用随附的参考辅助库来选用这些增强信息：

```ts
import { decodeUsageMeta, summarizeTurn, decodeEventMeta, decodeEventNotification } from "claude-acp";

// On each usage_update frame → rich cost/cache/per-model the stock adapter drops:
const usage = decodeUsageMeta(frame);            // { final, total_cost_usd, perModel, … } | undefined
const line = summarizeTurn(framesThisTurn);      // "usage(final) … cost $0.0216 · standard/global · models: …"

// Surfaced events:
const ev = decodeEventMeta(frame);               // Tier-4 (on a chat chunk)
const ev3 = decodeEventNotification(notifParams);// Tier-3 (on a `_claude/event` notification)
```

`enhanced.usage` and `enhanced.events` are advertised on by default. The full enrichment contract is [`docs/meta-schema-reference.md`](docs/meta-schema-reference.md).

`enhanced.usage` 与 `enhanced.events` 默认通告开启。完整的增强契约见 [`docs/meta-schema-reference.md`](docs/meta-schema-reference.md)。

### Steering, setModel & forced interrupt / 引导、切模型与强制中断

A `session/prompt` sent **while a turn is in flight is not rejected** — it is pushed onto the live input and `claude` decides steer-vs-FIFO. Client guidance:

一个在**某一轮进行中途**发出的 `session/prompt` **不会被拒绝**——它会被推入实时输入，由 `claude` 决定是「引导（steer）」还是「排队（FIFO）」。客户端指引：

```ts
import { decodeSteered, isSteeredResponse } from "claude-acp";

// A prompt's PromptResponse may settle `cancelled` + steered when a follow-up superseded it:
const steered = decodeSteered(promptResponse); // { steered: true; byPromptUuid?; … } | undefined
```

- **The early prompt's outcome is unpredictable (B1):** the SAME action (a 2nd prompt while busy) settles the earlier prompt as `end_turn` (FIFO / atomic turn) OR `cancelled` + `_meta.claudeCode.steered` (merge / tool turn), depending on whether `claude` was mid-tool. Handle both. `stopReason` stays the standard `"cancelled"` (a neutral client sees a valid cancel); the steer nuance rides in `_meta`.
- **Merged usage (B2):** the merged interaction's usage is attributed to the superseding turn; the superseded turn reports no usage. A steered turn's `usage_update.used` dips-then-climbs (RC-7) — a display artifact; the merged total is correct.
- **setModel:** switch the model mid-session via the ACP `session/set_config_option` "model" config option (advertised via a `config_option_update` after the first prompt, if the client advertised `clientCapabilities.session.configOptions`). Takes effect on the NEXT turn.
- **Forced interrupt-and-redirect:** attach `_meta.claudeCode.interrupt: true` to a prompt to stop the current turn NOW (don't wait for a tool boundary) then run the new prompt — the interrupted turn settles a plain `cancelled` (NOT steered).

- **先发 prompt 的结局不可预测（B1）：** 同一个动作（忙时发第二个 prompt）会把先前那个 prompt 结算成 `end_turn`（FIFO/原子轮）**或** `cancelled` + `_meta.claudeCode.steered`（合并/工具轮），取决于 `claude` 当时是否正在工具中途。两种都要处理。`stopReason` 保持标准的 `"cancelled"`（中立客户端看到的是一次合法取消）；引导的细微差别藏在 `_meta` 里。
- **合并用量（B2）：** 合并交互的用量归属到那个「取而代之」的轮次；被取代的轮次不报用量。一个被引导轮次的 `usage_update.used` 会先降后升（RC-7）——这是显示假象；合并后的总量是对的。
- **setModel：** 经 ACP `session/set_config_option` 的「model」配置项在会话中途切换模型（若客户端声明了 `clientCapabilities.session.configOptions`，则在首个 prompt 之后经 `config_option_update` 通告）。在**下一轮**生效。
- **强制中断并改向：** 给一个 prompt 附上 `_meta.claudeCode.interrupt: true`，可立即停止当前轮次（不等工具边界）再跑新 prompt——被中断的轮次结算为一个普通的 `cancelled`（**不是** steered）。

As-built architecture (the turn-state machine, gate split, orphan bookkeeping, wire contract): [`docs/steering-setmodel/as-built.md`](docs/steering-setmodel/as-built.md).

as-built 架构（轮次状态机、gate 拆分、孤儿记账、线上契约）：[`docs/steering-setmodel/as-built.md`](docs/steering-setmodel/as-built.md)。

## Neutral-client compatibility & drift / 中立客户端兼容性与漂移

- **Neutral compatibility** is a hard invariant: every standard ACP field is correct on its own and all extras live only under `_meta.claudeCode` / the `_claude/event` notification. A client that strips all `_meta` still gets coherent, complete ACP — proven by `test/neutral-compat.test.ts` (every fixture frame stays valid standard ACP with `_meta` removed).
- **Upstream-tracking tax (forking).** The mapping is pinned to a `claude` build (the one the golden fixtures were captured on — `FIXTURE_CLAUDE_BUILD`). The agent detects the live build from `system:init` and logs a one-line **drift warning** to stderr when it differs. The **drift suite** is the golden test set: re-capture the corpus against a new build (`bun test/fixtures/capture.ts`) and run `bun test` — green means the mapping still holds; failures localize the drift. Budget ongoing re-verification per build. (Re-capture is a maintainer task: it drives the **stock** adapter in the git-ignored `refs/` RE checkout, so it isn't reproducible from a published package.)

- **中立兼容性**是一条硬不变量：每个标准 ACP 字段自身都是对的，所有额外信息只存放在 `_meta.claudeCode`/`_claude/event` 通知之下。一个把所有 `_meta` 剥光的客户端仍能得到自洽、完整的 ACP——由 `test/neutral-compat.test.ts` 证明（移除 `_meta` 后每一帧 fixture 仍是合法的标准 ACP）。
- **跟踪上游的代价（fork）。** 该映射被钉在某个 `claude` 构建上（即 golden fixtures 采集时所用的那个——`FIXTURE_CLAUDE_BUILD`）。智能体从 `system:init` 探测运行时构建，若不同则向 stderr 打一行**漂移警告**。**漂移套件**就是那套 golden 测试：针对新构建重新采集语料（`bun test/fixtures/capture.ts`）并跑 `bun test`——全绿即映射仍成立；失败则定位到漂移点。每个构建都要预留持续再验证的成本。（重新采集是维护者任务：它在被 git 忽略的 `refs/` RE 检出中驱动**官方**适配器，因此无法从已发布的包里复现。）

## Development / 开发

Targets **Bun** — the product ships as a `bunx` package: `bunx claude-acp` executes the TypeScript `bin` (`src/index.ts`) directly under Bun, no build step. The stdio smoke test spawns the agent on Bun (the ship runtime); `tsc --noEmit` is type-check only.

目标运行时是 **Bun**——产品以 `bunx` 包发布：`bunx claude-acp` 在 Bun 下直接执行 TypeScript `bin`（`src/index.ts`），无构建步骤。stdio 冒烟测试在 Bun（发布运行时）上拉起智能体；`tsc --noEmit` 仅做类型检查。

```sh
bun install
bun test             # handshake smoke test (subprocess on Bun) + in-process unit/connection tests
bun run typecheck    # tsc --noEmit (also type-checks the test sources)
bun run lint
bun test/fixtures/capture.ts   # regenerate the golden fixture corpus (needs a logged-in claude)
```

What the adapter implements is described section by section above; the milestone status is in [`docs/ROADMAP.md`](docs/ROADMAP.md), the dated delivery history in [`docs/CHANGELOG.md`](docs/CHANGELOG.md), and the per-stage implementation plan in [`docs/overview-plan.md`](docs/overview-plan.md). The mapping core is a deterministic SDK-message→ACP reducer, pinned to a `claude` build and covered by the golden-fixture suite (see *Neutral-client compatibility & drift* above).

适配器实现了什么由上文逐节描述；里程碑状态见 [`docs/ROADMAP.md`](docs/ROADMAP.md)，带日期的交付历史见 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)，per-stage 实现计划见 [`docs/overview-plan.md`](docs/overview-plan.md)。映射内核是一个确定性的 SDK-message→ACP reducer，钉在某个 `claude` 构建上、由 golden-fixture 套件覆盖（见上文*中立客户端兼容性与漂移*）。

### Known limitations & parity deltas / 已知限制与 parity 差异

What the adapter does **not** reproduce, or has deferred:

- The leading `available_commands_update` (a session-setup frame whose descriptions aren't on the SDK wire) and the PostToolUse hook-diff `tool_call_update` are not reproduced.
- SDK `stop_reason` values pass through un-mapped (the golden fixtures settle `end_turn`).
- Tool-title parity deltas for tools **not** in the golden fixtures (the fork's `toolInfoFromToolUse` covers the common built-ins + a generic fallback): `Bash` empty-command title is `Bash` not `Terminal`; `Grep`/`Task`/`Agent` route through the generic fallback rather than their bespoke stock titles; `TodoWrite`/`Task*` emit a `think` tool_call instead of being folded into a `plan`.
- The permission-request interleave ordering (the request fires between the consolidated `tool_call_update` and the `tool_result` update) is driven by the live SDK callback, not the pure reducer, and is not asserted by a test.
- Deep subagent-nesting fidelity is best-effort: gap-5 tags a Task subagent's inner tool calls and surfaces its completion, but nesting beyond that is not guaranteed.
- **Deferred enrichment:** `document` structured data → native ACP `resource` (no oracle/shape/fixture yet — it still rides under `_meta`).
- **Deferred turn control:** file-state rewind (`rewindFiles`) + checkpointing.
- **Managed-Agents backend:** no `fork`, no full `loadSession` history replay, and raw `mcpServers` are intentionally not consumed (ADR-022).

These are the caveats of the shipped product; the optional follow-ups, future features, and per-feature deferred sub-items behind them are tracked in [`docs/deferred-backlog.md`](docs/deferred-backlog.md).

适配器**不**复现、或已推迟的部分：

- 开头的 `available_commands_update`（一个其描述不在 SDK 线上的会话建立帧）与 PostToolUse 钩子差异的 `tool_call_update` 不被复现。
- SDK 的 `stop_reason` 值未经映射透传（golden fixtures 结算为 `end_turn`）。
- 对**不在** golden fixtures 中的工具的标题对齐差异（fork 的 `toolInfoFromToolUse` 覆盖常见内置工具 + 一个通用回落）：`Bash` 空命令标题是 `Bash` 而非 `Terminal`；`Grep`/`Task`/`Agent` 走通用回落而非各自定制的官方标题；`TodoWrite`/`Task*` 发出一个 `think` tool_call，而不是被折进一个 `plan`。
- 权限请求的交错顺序（请求在合并后的 `tool_call_update` 与 `tool_result` 更新之间触发）由实时 SDK 回调驱动、而非纯 reducer，且没有测试断言它。
- 深层子智能体嵌套的保真度是尽力而为：gap-5 会给 Task 子智能体的内层工具调用打标记并呈现其完成，但更深的嵌套不做保证。
- **推迟的增强：** `document` 结构化数据 → 原生 ACP `resource`（尚缺 oracle/形状/fixture——目前仍藏在 `_meta` 之下）。
- **推迟的轮次控制：** 文件状态 rewind（`rewindFiles`）+ 检查点。
- **Managed-Agents 后端：** 不支持 `fork`、不支持完整 `loadSession` 历史回放，且原始 `mcpServers` 被有意不消费（ADR-022）。

以上是已交付产品的告诫；其背后的可选跟进项、未来特性、以及各特性的推迟子项登记在 [`docs/deferred-backlog.md`](docs/deferred-backlog.md)。

## Legal / handling / 法务与素材处置

Build only on **public** surfaces: `@agentclientprotocol/sdk`, the public Claude Agent SDK, the public ACP spec, and our *documented understanding* of the stream-json protocol. **Do not** vendor or ship the extracted Anthropic binary source (that stays local in `../../refs/`). The official adapter is Apache-2.0, so forking/extending it is clean; respect its license/notices if used.

只构建在**公开**面上：`@agentclientprotocol/sdk`、公开的 Claude Agent SDK、公开的 ACP 规范，以及我们对 stream-json 协议的*有文档记录的理解*。**不要**把抽取出的 Anthropic 二进制源码 vendor 进来或随产品发布（那些留在本地 `../../refs/`）。官方适配器是 Apache-2.0，因此 fork/扩展它是干净的；若使用，请尊重其许可证/声明。
