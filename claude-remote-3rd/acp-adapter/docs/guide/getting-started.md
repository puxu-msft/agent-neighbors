# Getting started / 快速上手

**Purpose:** install claude-acp, run the stdio ACP agent, wire it into an editor, and drive a first turn. / **目的：** 安装 claude-acp，跑起 stdio ACP 智能体，接进编辑器，走通第一轮。

**When to use:** you have a logged-in `claude` on `PATH` and want the enhanced ACP agent running under an editor (Zed and other ACP clients) in a few minutes. / **何时用：** 你已有一个登录好的 `claude` 在 `PATH` 上，想在几分钟内把增强型 ACP 智能体跑在编辑器（Zed 或其它 ACP 客户端）下。

## Prerequisites / 前置条件

- **Bun.** The product ships as a `bunx` package and runs TypeScript directly — no build step. Install from [bun.sh](https://bun.sh). / **Bun**：产品以 `bunx` 包发布，直接运行 TypeScript——无构建步骤。
- **A logged-in `claude` on `PATH`.** The default (Local-SDK) backend drives your local `claude` binary; the adapter itself doesn't authenticate. / **`PATH` 上一个登录好的 `claude`**：默认（Local-SDK）后端驱动你本地的 `claude` 二进制；适配器自身不做鉴权。

## Install / 安装

From a checkout of this package: / 从本包的检出目录：

```sh
bun install
```

No compile step is needed — `bunx claude-acp` (or `bun src/index.ts`) executes the TypeScript entry (`src/index.ts`) directly under Bun. / 无需编译步骤——`bunx claude-acp`（或 `bun src/index.ts`）在 Bun 下直接执行 TypeScript 入口（`src/index.ts`）。

## Run the stdio agent / 运行 stdio 智能体

The default mode is a **stdio ACP agent**: one connection per subprocess, speaking ACP over stdin/stdout. Run it directly to confirm it starts (it will sit waiting for an ACP `initialize` on stdin): / 默认模式是 **stdio ACP 智能体**：每个子进程一条连接，经 stdin/stdout 说 ACP。直接运行以确认它能启动（它会等待 stdin 上的 ACP `initialize`）：

```sh
bunx claude-acp          # published package
bun src/index.ts         # from a checkout
```

Normally you don't run it by hand — an ACP **client** (your editor) spawns this command and speaks the protocol for you. There is nothing to configure for the default: an unset environment means stock stdio behavior. / 通常你不手动跑它——一个 ACP **客户端**（你的编辑器）会派生这条命令并替你说协议。默认无需任何配置：环境未设 = 原生 stdio 行为。

## Wire an editor (Zed-style) / 接入编辑器（Zed 风格）

Neutral ACP clients need zero configuration beyond the command. Point the client's agent config at `bunx claude-acp` and standard ACP works; the `_meta.claudeCode` enrichment is ignored harmlessly by clients that don't read it. Example Zed `settings.json`: / 中立 ACP 客户端除了命令之外无需任何配置。把客户端的 agent 配置指向 `bunx claude-acp`，标准 ACP 即可工作；不读 `_meta.claudeCode` 的客户端会无害地忽略增强字段。Zed `settings.json` 示例：

```jsonc
{
  "agent_servers": {
    "claude-acp": { "command": "bunx", "args": ["claude-acp"] }
  }
}
```

To pass adapter options (e.g. select a backend), add an `env` block — these are operator-locked launch values: / 要传入适配器选项（如选后端），加一个 `env` 块——这些是 operator-locked 的启动值：

```jsonc
{
  "agent_servers": {
    "claude-acp": {
      "command": "bunx",
      "args": ["claude-acp"],
      "env": { "CLAUDE_ACP_WEB_SEARCH": "builtin" }
    }
  }
}
```

## Your first turn / 第一轮

Once the editor is wired, open the Claude agent in it and send a prompt. Under the hood the client does the ACP dance: `initialize` (capability negotiation) → `session/new` (with your project `cwd`) → `session/prompt`. Tool calls surface as `session/request_permission` prompts you approve in the editor. See [Agent mode](agent-mode.md) for the full contract. / 编辑器接好后，在其中打开 Claude 智能体并发一个 prompt。底层客户端会走 ACP 流程：`initialize`（能力协商）→ `session/new`（带你的项目 `cwd`）→ `session/prompt`。工具调用以 `session/request_permission` 提示出现，你在编辑器里批准。完整契约见 [Agent mode](agent-mode.md)。

**Enhanced clients** can read the extra Claude-specific data (cost, cache tokens, per-model usage, events) via the bundled reference helper — see [Capabilities](capabilities.md). Neutral clients get correct standard ACP with the extras silently dropped. / **增强客户端**可经随附的参考辅助库读取额外的 Claude 专有数据（成本、缓存 token、按模型用量、事件）——见 [Capabilities](capabilities.md)。中立客户端得到正确的标准 ACP，额外字段被静默丢弃。

## Where the config dir lives / 配置目录在哪

The adapter has **no config file of its own** — all options are `CLAUDE_ACP_*` environment variables ([Configuration reference](configuration.md)). The `claude` it drives keeps its auth/history/transcripts in `CLAUDE_CONFIG_DIR` (default `~/.claude`). In server mode you can isolate that per session — see [Security & operations](security-and-operations.md). / 适配器**没有自己的配置文件**——所有选项都是 `CLAUDE_ACP_*` 环境变量（[Configuration reference](configuration.md)）。它驱动的 `claude` 把鉴权/历史/transcript 存在 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）。服务器模式下可逐会话隔离——见 [Security & operations](security-and-operations.md)。

## Sanity check / 健康检查

From a checkout, the handshake smoke test spawns the agent on Bun and drives a real ACP `initialize`: / 从检出目录，握手冒烟测试在 Bun 上派生智能体并驱动一次真实的 ACP `initialize`：

```sh
bun test             # handshake smoke test + in-process unit/connection tests
bun run typecheck    # tsc --noEmit
```

## See also / 另见

- [Agent mode (stdio)](agent-mode.md) — the ACP contract, permissions, capabilities, lifecycle.
- [Server mode (WS/HTTP)](server-mode.md) — when you need a listening, multi-connection agent.
- [Backends](backends.md) — Local-SDK (default) vs Managed-Agents cloud.
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var.
- Project [`README`](../../README.md) "Usage" — the canonical quickstart.
