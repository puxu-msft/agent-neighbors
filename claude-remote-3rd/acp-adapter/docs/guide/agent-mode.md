# Agent mode (stdio) / 智能体模式（stdio）

**Purpose:** the default local ACP agent — one stdio connection per subprocess, spawned by an editor. / **目的：** 默认的本地 ACP 智能体——每个子进程一条 stdio 连接，由编辑器派生。

**When to use:** the normal case. A single editor on one machine drives Claude through a private, per-subprocess stdio pipe. No port, no auth, no listener — the editor owns the process lifetime. For a listening, multi-connection agent (remote/hosted, several clients), use [Server mode](server-mode.md) instead. / **何时用：** 常规情形。单台机器上的一个编辑器经私有的、逐子进程的 stdio 管道驱动 Claude。无端口、无鉴权、无监听器——编辑器掌管进程生命周期。若需监听式多连接智能体（远程/托管、多客户端），改用 [Server mode](server-mode.md)。

## How an editor spawns it / 编辑器如何派生它

The client runs the configured command (`bunx claude-acp`) as a subprocess and speaks ACP over its stdin/stdout. `src/index.ts` reads `CLAUDE_ACP_MODE` (unset/anything-but-`server` → `agent`) and hands off to the stdio front-end, which wires the engine onto the stdio stream. One process = one ACP connection = one client. / 客户端把配置的命令（`bunx claude-acp`）当子进程运行，经其 stdin/stdout 说 ACP。`src/index.ts` 读 `CLAUDE_ACP_MODE`（未设/非 `server` → `agent`），交给 stdio 前端，把引擎接到 stdio 流上。一个进程 = 一条 ACP 连接 = 一个客户端。

Minimal editor config (Zed-style) — see [Getting started](getting-started.md) for the full walkthrough: / 最简编辑器配置（Zed 风格）——完整流程见 [Getting started](getting-started.md)：

```jsonc
{ "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"] } } }
```

## The ACP contract / ACP 契约

A turn follows the standard Agent Client Protocol flow, driven by the client: / 一轮遵循标准 Agent Client Protocol 流程，由客户端驱动：

1. **`initialize`** — capability negotiation (below). / 能力协商（见下）。
2. **`session/new`** — opens a session bound to a working directory (`cwd`). The ACP `sessionId` **is** the underlying SDK session id (unified), so a client can persist one id and later `session/load` or `session/resume` it. / 开一个绑定工作目录（`cwd`）的会话。ACP `sessionId` **就是**底层 SDK 会话 id（统一），因此客户端可持久化一个 id，之后 `session/load` 或 `session/resume`。
3. **`session/prompt`** — runs a turn; the agent streams `session/update` notifications (assistant text, tool calls, usage) and settles a `PromptResponse` with a `stopReason`. / 跑一轮；智能体流式发送 `session/update` 通知（助手文本、工具调用、用量），并以带 `stopReason` 的 `PromptResponse` 结算。
4. **`session/cancel`** — aborts the in-flight turn. / 中止进行中的一轮。

Everything Claude-specific that standard ACP has no field for rides under `_meta.claudeCode` (or the `_claude/event` notification), so a neutral client that strips all `_meta` still sees coherent, complete ACP. See [Capabilities](capabilities.md). / 所有标准 ACP 无字段承载的 Claude 专有信息都藏在 `_meta.claudeCode`（或 `_claude/event` 通知）之下，因此把所有 `_meta` 剥光的中立客户端仍看到自洽、完整的 ACP。见 [Capabilities](capabilities.md)。

## Capabilities negotiated / 协商的能力

At `initialize` the agent advertises its capabilities. The Claude enrichment is announced under `agentCapabilities._meta.claudeCode.enhanced` — `enhanced.usage` and `enhanced.events` are **on by default**. A client opts in by reading that flag and using the bundled reference helper (`decodeUsageMeta`, `summarizeTurn`, …); a neutral client ignores it. / 在 `initialize` 时智能体通告其能力。Claude 增强信息在 `agentCapabilities._meta.claudeCode.enhanced` 下通告——`enhanced.usage` 与 `enhanced.events` **默认开启**。客户端读取该标志并使用随附参考辅助库（`decodeUsageMeta`、`summarizeTurn`……）即可选用；中立客户端忽略它。

The agent also records the **client's** capabilities from `initialize` (e.g. `clientCapabilities.session.configOptions`) — that gates the late model-selector advertisement (`config_option_update` after the first prompt). A client that didn't advertise config options never receives it. See setModel in [Capabilities](capabilities.md). / 智能体也记录 `initialize` 里**客户端**的能力（如 `clientCapabilities.session.configOptions`）——它门控晚通告的模型选择器（首个 prompt 后的 `config_option_update`）。未通告 config options 的客户端永不收到它。

## Permission prompts / 权限提示

When the model wants to run a tool, the agent asks the client via **`session/request_permission`** — the editor shows an approve/deny prompt, and the tool runs only on allow. This is the same `canUseTool` gate for every tool, including the built-in `web_search` ([Web search](web-search.md)) and the editor's own `fs` tools. Nothing executes without passing this gate. / 当模型要跑工具时，智能体经 **`session/request_permission`** 询问客户端——编辑器弹出批准/拒绝提示，仅在允许时工具才运行。这对每个工具都是同一个 `canUseTool` 门，包括内置 `web_search`（[Web search](web-search.md)）与编辑器自身的 `fs` 工具。不通过此门则什么都不执行。

## cwd / 工作目录

Each session carries a `cwd` from `session/new` (and `session/load`/`resume`/`fork`). That directory is where the driven `claude` runs — its file tools, transcript location, and relative-path resolution are all rooted there. One process can hold multiple sessions with different `cwd`s. / 每个会话从 `session/new`（以及 `session/load`/`resume`/`fork`）携带一个 `cwd`。被驱动的 `claude` 就在该目录运行——其文件工具、transcript 位置、相对路径解析都以此为根。一个进程可持有多个不同 `cwd` 的会话。

## Disconnect / exit behavior / 断开与退出行为

When the ACP connection closes (the editor exits or drops the pipe), the agent's `dispose()` runs and tears down **every** live session: it aborts the `claude` subprocess(es) and ends their inputs. This is best-effort — a teardown failure is logged to **stderr** (never the ACP wire) and swallowed so it can't crash the process. / 当 ACP 连接关闭（编辑器退出或断开管道），智能体的 `dispose()` 运行并拆除**每个**活会话：中止 `claude` 子进程并结束其输入。这是尽力而为的——拆除失败记到 **stderr**（绝不进 ACP 线上）并吞掉，使其不会让进程崩溃。

For stdio this dispose-on-close is a convenience (the OS reaps a one-connection process anyway); for [Server mode](server-mode.md) it is **required** (else a closed connection leaks its sessions' subprocesses). The same code path serves both. / 对 stdio 这个「关闭即销毁」是便利（反正 OS 会回收单连接进程）；对 [Server mode](server-mode.md) 它是**必需**的（否则关闭的连接会泄漏其会话的子进程）。两者走同一条代码路径。

## Env vars in play / 涉及的环境变量

Agent mode reads essentially **no** required config — an unset environment is stock behavior. The optional enhancements that also work in stdio: web search (`CLAUDE_ACP_WEB_SEARCH`), the below-SDK shim (`CLAUDE_ACP_SHIM`), telemetry (`CLAUDE_ACP_TELEMETRY=all` to include stdio), and backend selection (`CLAUDE_ACP_BACKEND`). Full list: [Configuration reference](configuration.md). / 智能体模式基本**不**读任何必需配置——环境未设即原生行为。在 stdio 下也生效的可选增强：联网搜索（`CLAUDE_ACP_WEB_SEARCH`）、below-SDK shim（`CLAUDE_ACP_SHIM`）、遥测（`CLAUDE_ACP_TELEMETRY=all` 才含 stdio）、后端选择（`CLAUDE_ACP_BACKEND`）。完整列表：[Configuration reference](configuration.md)。

## See also / 另见

- [Getting started](getting-started.md) — install + wire an editor + first turn.
- [Server mode (WS/HTTP)](server-mode.md) — the listening, multi-connection sibling.
- [Capabilities](capabilities.md) — the `_meta.claudeCode` enrichment, setModel, steering.
- Design: two delivery forms & the recommended architecture — [`../overview-design.md`](../overview-design.md).
