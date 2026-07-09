# Getting started / 快速上手

**Purpose:** install claude-acp, run the stdio ACP agent, wire it into an editor, and drive a first turn. / **目的：** 安装 claude-acp，跑起 stdio ACP 智能体，接进编辑器，走通第一轮。

**When to use:** you have a logged-in `claude` on `PATH` and want the enhanced ACP agent running under an editor (Zed and other ACP clients) in a few minutes. / **何时用：** 你已有一个登录好的 `claude` 在 `PATH` 上，想在几分钟内把增强型 ACP 智能体跑在编辑器（Zed 或其它 ACP 客户端）下。

## Prerequisites / 前置条件

- **Bun.** The product ships as a `bunx` package and runs TypeScript directly — no build step. Install from [bun.sh](https://bun.sh). / **Bun**：产品以 `bunx` 包发布，直接运行 TypeScript——无构建步骤。
- **An installed, logged-in `claude`.** The default (Local-SDK) backend drives your local `claude` binary; the adapter itself doesn't authenticate. (The agent SDK locates the binary via its own platform package / Bun's cache — not your shell `PATH` per se — so "installed + logged-in" is the real requirement; `command -v claude` is just a handy way to confirm it and to point `CLAUDE_CODE_EXECUTABLE` at one.) / **一个装好、登录好的 `claude`**：默认（Local-SDK）后端驱动你本地的 `claude` 二进制；适配器自身不做鉴权。（agent SDK 经自带平台包 / Bun 缓存定位该二进制——并非你的 shell `PATH` 本身——所以真正的前提是「装好+登录好」；`command -v claude` 只是确认它、以及给 `CLAUDE_CODE_EXECUTABLE` 取路径的便捷方式。）

## Install / 安装

From a checkout of this package: / 从本包的检出目录：

```sh
bun install
```

No compile step is needed — `bunx claude-acp` (or `bun src/index.ts`) executes the TypeScript entry (`src/index.ts`) directly under Bun. / 无需编译步骤——`bunx claude-acp`（或 `bun src/index.ts`）在 Bun 下直接执行 TypeScript 入口（`src/index.ts`）。

## Copy-and-run (portable bundle) / 拷贝即跑（便携 bundle）

To run on another machine **without** an npm install (offline, a colleague's box, CI cache), build a single self-contained file and copy just that: / 要在另一台机器上**免 npm install**运行（离线、同事的机器、CI 缓存），构建一个自足单文件，只拷它：

```sh
bun run build            # → dist/claude-acp.js (~3 MB) + dist/claude-acp-shim.mjs
# copy dist/claude-acp.js to the target, then:
bun claude-acp.js        # runs the stdio ACP agent, same as bunx claude-acp
```

The bundle inlines all JS dependencies, but it is **not** fully self-contained: like any run of this adapter it drives a **separate native `claude` binary** (a ~230 MB executable it does not — and cannot — bundle). Under Bun the agent SDK locates that binary via **Bun's global install cache / auto-install** (`~/.bun/install/cache`), so on a machine where you have run `bun install` for this SDK (or that has network for auto-install) the copied bundle resolves `claude` automatically — no extra config. / bundle 内联了所有 JS 依赖，但**并非**完全自足：和本适配器的任何一次运行一样，它要驱动一个**独立的原生 `claude` 二进制**（约 230 MB，无法打包进 bundle）。在 Bun 下，agent SDK 经 **Bun 的全局安装缓存 / 自动安装**（`~/.bun/install/cache`）定位该二进制——所以在你 `bun install` 过本 SDK（或有网络可自动安装）的机器上，拷过去的 bundle 会自动找到 `claude`，无需额外配置。

**When Bun cannot resolve it** (air-gapped, no cache, or you want to pin a specific build), point the adapter at a claude binary explicitly: / **当 Bun 无法解析时**（离网、无缓存、或你想钉住特定构建），显式指定一个 claude 二进制：

```sh
CLAUDE_CODE_EXECUTABLE="$(command -v claude)" bun claude-acp.js
```

> **Security / 安全**: `CLAUDE_CODE_EXECUTABLE` is an **exec sink** — the adapter spawns exactly the path it names. Set it only from operator-trusted config (the same trust boundary as the rest of the process environment); never from untrusted input. / `CLAUDE_CODE_EXECUTABLE` 是一个 **exec sink**——适配器会 spawn 它指向的确切路径。只从 operator 可信的配置里设置它（与进程环境其余部分同一信任边界），绝不要用不可信输入。

The build also emits `dist/claude-acp-shim.mjs`, a **node-runnable** Form-B tap host for pointing `CLAUDE_CODE_EXECUTABLE` at a `.mjs` (needs `node` on the target's `PATH`) — see [Form-B shim design §11](../form-b-shim/design.md). / 构建还产出 `dist/claude-acp-shim.mjs`，一个 **node 可运行**的 Form-B tap host，用于把 `CLAUDE_CODE_EXECUTABLE` 指向 `.mjs`（目标机 `PATH` 需有 `node`）——见 [Form-B shim design §11](../form-b-shim/design.md)。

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

From a checkout, the staged Gate-A E2E (`test/smoke.test.ts`) spawns the agent on Bun over real ACP stdio and — for free, no credits — drives a full turn to `end_turn` with a deterministic fake-claude oracle (`test/support/fake-claude-query.mjs`); `RC_E2E_BILL=1` adds one real-claude turn: / 从检出目录，分阶段 Gate-A E2E（`test/smoke.test.ts`）在 Bun 上经真 ACP stdio 派生智能体，并**免费、不花额度**地用确定性 fake-claude oracle（`test/support/fake-claude-query.mjs`）驱动一轮到 `end_turn`；`RC_E2E_BILL=1` 追加一轮真 claude：

```sh
bun test                                # free: boot + full deterministic turn E2E + in-process suite
RC_E2E_BILL=1 bun test test/smoke.test.ts   # + one real-claude turn (spends credits)
bun run typecheck                       # tsc --noEmit
```

## See also / 另见

- [Agent mode (stdio)](agent-mode.md) — the ACP contract, permissions, capabilities, lifecycle.
- [Server mode (WS/HTTP)](server-mode.md) — when you need a listening, multi-connection agent.
- [Backends](backends.md) — Local-SDK (default) vs Managed-Agents cloud.
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var.
- Project [`README`](../../README.md) "Usage" — the canonical quickstart.
