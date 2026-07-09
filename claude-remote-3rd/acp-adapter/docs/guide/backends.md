# Backends / 后端

**Purpose:** choose where a turn actually executes — the default in-process **Local-SDK** (drives your local `claude` binary) or a self-hosted **Managed-Agents** cloud backend (Form C). / **目的：** 选择一轮实际在哪执行——默认的进程内 **Local-SDK**（驱动你本地的 `claude` 二进制）或自托管的 **Managed-Agents** 云后端（Form C）。

**When to use:** stick with Local-SDK for normal local/editor use (no config). Switch to Managed-Agents when you want turns to run through a hosted `/v1/sessions` service (centralized execution, shared infra) rather than a `claude` on the same machine. / **何时用：** 常规本地/编辑器使用留在 Local-SDK（无需配置）。当你想让轮次经托管的 `/v1/sessions` 服务（集中执行、共享基础设施）运行、而非同机 `claude` 时，切到 Managed-Agents。

Both backends sit behind ONE session manager, sharing the load/resume/fork machinery; they differ only in the turn-execution strategy. / 两个后端位于同一个会话管理器之后，共享 load/resume/fork 机制；仅在轮次执行策略上不同。

## Local-SDK (default) / 本地 SDK（默认）

`CLAUDE_ACP_BACKEND=local` (or unset). The adapter runs the Claude Agent SDK **in-process** with a long-lived per-session `query()`, driving the local `claude` binary. This is the full-fidelity path — every enhancement (steering, setModel, fork/rewind-by-message, the `_meta` enrichment) is available. No backend config is needed. / `CLAUDE_ACP_BACKEND=local`（或未设）。适配器在**进程内**跑 Claude Agent SDK，用长驻的逐会话 `query()` 驱动本地 `claude` 二进制。这是全保真路径——每项增强（引导、切模型、按消息 fork/rewind、`_meta` 增强）都可用。无需后端配置。

```sh
bunx claude-acp          # local backend, nothing to set
```

## Managed-Agents cloud (Form C) / 托管 Agents 云（Form C）

`CLAUDE_ACP_BACKEND=managed-agents`. The same agent executes through a self-hosted **Managed Agents `/v1/sessions`** backend (e.g. the sibling `../managed-agents-api/`, itself backed by a real local `claude`) instead of the in-process SDK. The adapter becomes an ACP↔MA translator; each prompt runs a per-turn `runTurn` against the backend. / `CLAUDE_ACP_BACKEND=managed-agents`。同一个智能体经自托管的 **Managed Agents `/v1/sessions`** 后端（如兄弟目录 `../managed-agents-api/`，其背后是真实的本地 `claude`）执行，而非进程内 SDK。适配器成为 ACP↔MA 翻译器；每个 prompt 对后端跑一次逐轮 `runTurn`。

### Run it / 运行

1. Start the backend (serves `:8787`, backed by a real local `claude`): / 启动后端（监听 `:8787`，背后是真实本地 `claude`）：
   ```sh
   cd ../managed-agents-api && bun install && bun run start
   ```
2. Point the adapter at it, then launch as usual: / 把适配器指向它，再照常启动：
   ```sh
   CLAUDE_ACP_BACKEND=managed-agents \
   CLAUDE_ACP_MA_BASE_URL=http://localhost:8787 \
   bunx claude-acp
   ```
   Or in an editor (Zed) config: / 或在编辑器（Zed）配置里：
   ```jsonc
   { "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"],
       "env": { "CLAUDE_ACP_BACKEND": "managed-agents", "CLAUDE_ACP_MA_BASE_URL": "http://localhost:8787" } } } }
   ```

### Env vars / 环境变量

| var | default | meaning |
|---|---|---|
| `CLAUDE_ACP_BACKEND` | `local` | `managed-agents` to use the MA backend |
| `CLAUDE_ACP_MA_BASE_URL` | *(unset)* | MA base URL, e.g. `http://localhost:8787` (**required** for `managed-agents`) |
| `CLAUDE_ACP_API_KEY` | `sk-acp` | `x-api-key` sent to the backend (config read leaves it unset; the wire applies the `sk-acp` fallback, no-op'd by the local impersonator) |
| `CLAUDE_ACP_BETA` | `managed-agents-2026-04-01` | `anthropic-beta` header |

Exact scope for all four: [Configuration reference](configuration.md) (Backend family). / 四者的精确作用域见 [Configuration reference](configuration.md)。

## When / why each / 各自何时、为何

| | Local-SDK | Managed-Agents |
|---|---|---|
| execution | in-process SDK → local `claude` | hosted `/v1/sessions` → its own `claude` |
| config | none | `MA_BASE_URL` (+ optional key/beta) |
| best for | local/editor use, full fidelity | centralized/hosted execution, shared backend |
| fidelity | full (all enhancements) | parity with seams (below) |

## Parity notes + remaining seams / parity 说明与遗留接缝

Tool permissions (`session/request_permission`) and the editor's **fs** capability (surfaced as curated `editor_read_file` / `editor_write_file` custom tools) work over the MA backend. The full stack — editor → ACP → adapter → managed-agents-api → real `claude` — is exercised by **Gate B** [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts) (`bun test test/ma-e2e.test.ts` free; `RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` for a real-claude run). / 工具权限与编辑器 **fs** 能力在 MA 后端上都能工作；整条栈由 **Gate B** [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts) 走通（`bun test test/ma-e2e.test.ts` 免费；`RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` 触发真 claude 运行）。

**Not reproduced on the MA backend** (deltas vs Local-SDK): / **MA 后端上不复现**（相对 Local-SDK 的差异）：

- **No `fork`** and **no full `loadSession` history replay.** / 不支持 `fork`，不支持完整 `loadSession` 历史回放。
- **Raw `mcpServers` are intentionally not consumed** (ADR-022 / ADR-021 scoping — see [`../managed-agents-and-acp.md`](../managed-agents-and-acp.md)). / 原始 `mcpServers` 被有意不消费（ADR-022 / ADR-021 定界）。
- The MA path adds no `mcpServers` into the query, so the operator-locked web-search MCP is a Local-SDK feature. / MA 路径不向查询加 `mcpServers`，因此 operator-locked 的联网搜索 MCP 是 Local-SDK 特性。

## See also / 另见

- Design + the 3-layer stack + ADRs: [`../managed-agents-and-acp.md`](../managed-agents-and-acp.md).
- E2E: **Gate B** [`test/ma-e2e.test.ts`](../../test/ma-e2e.test.ts).
- [Configuration reference](configuration.md) — Backend family.
- [Server mode](server-mode.md) · [Security & operations](security-and-operations.md).
