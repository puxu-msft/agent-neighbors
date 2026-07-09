# Migrating from the official adapter / 从官方适配器迁移

**Purpose:** switch from the stock `@agentclientprotocol/claude-agent-acp` to this `claude-acp` with zero client changes — what you recover, how to switch, and the known parity deltas. / **目的：** 从官方 `@agentclientprotocol/claude-agent-acp` 换到本 `claude-acp`，客户端零改动——你能恢复什么、如何切换、以及已知的 parity 差异。

## It's a drop-in fork over the same ACP contract / 它是同一 ACP 契约上的即插即用 fork

This adapter is a **fork of the stock mapping core**, not a wrapper — it re-maps from the SDK message stream itself (wrapping can't fix native fields like the gated cost; see [`docs/overview-design.md`](../overview-design.md) Form A + [ADR-0001](../adr/0001-fork-mapping-core.md) "fork the mapping core"). Crucially it speaks the **same stdio ACP contract** as the official adapter: a `claude-agent-acp`-compatible executable the editor configures as its Claude agent. / 本适配器是**官方映射内核的 fork**、不是包装器——它直接从 SDK 消息流重新映射（包装修不了被门控的成本这类原生字段；见 [`docs/overview-design.md`](../overview-design.md) 的 Form A 与 [ADR-0001](../adr/)「fork the mapping core」）。关键是它说的是与官方适配器**相同的 stdio ACP 契约**：一个 `claude-agent-acp`-兼容的可执行文件，编辑器把它配成 Claude agent。

**A neutral ACP client needs zero changes.** Every standard ACP field is correct on its own; all Claude-specific extras live only under `_meta.claudeCode` and the `_claude/event` notification. A client that strips all `_meta` still gets coherent, complete ACP — this is a hard invariant, proven by `test/neutral-compat.test.ts` (every fixture frame stays valid standard ACP with `_meta` removed). So migrating is just pointing your editor at a different command. / **中立 ACP 客户端零改动。** 每个标准 ACP 字段自身都是对的；所有 Claude 专有额外信息只存放在 `_meta.claudeCode` 与 `_claude/event` 通知之下。把所有 `_meta` 剥光的客户端仍得到自洽、完整的 ACP——这是硬不变量，由 `test/neutral-compat.test.ts` 证明。所以迁移只是把编辑器指向另一条命令。

## How to switch / 如何切换

Point your editor/client's Claude-agent command at `claude-acp` instead of the stock package. Example Zed `settings.json`: / 把编辑器/客户端的 Claude-agent 命令指向 `claude-acp` 而非官方包。Zed `settings.json` 示例：

```jsonc
{ "agent_servers": { "claude-acp": { "command": "bunx", "args": ["claude-acp"] } } }
```

- Runs on **Bun** (`bunx claude-acp`, or `bun src/index.ts` from a checkout) — no build step. / 跑在 **Bun** 上（`bunx claude-acp`，或从检出跑 `bun src/index.ts`）——无构建步骤。
- Assumes a logged-in `claude` on `PATH` (same prerequisite as the stock adapter). / 假设 `claude` 已登录、在 `PATH` 上（与官方适配器同样的前提）。
- Everything else — `session/new`, `session/prompt`, permission requests, tool rendering — behaves the same, plus the recovered richness below. / 其余一切——`session/new`、`session/prompt`、权限请求、工具渲染——行为一致，外加下文恢复的富信息。
- No env is required for normal use; every enhancement (server mode, web search, shim, telemetry) is **default-off, opt-in via env** (`unset = stock behavior`). See [Getting started](getting-started.md). / 常规使用无需任何环境变量；一切增强（服务器模式、联网搜索、shim、遥测）均**默认关闭、经环境变量选择启用**（`unset = 原生行为`）。见 [Getting started](getting-started.md)。

## What it recovers vs the stock adapter / 相比官方适配器恢复了什么

The official adapter is a *lowest-common-denominator* translator: correct ACP, but it no-ops a set of Claude-specific richness classes (one `// Todo: process via status api` comment covers 5 of them; others are uncommented no-ops). Our reverse-engineering pinpoints exactly what's dropped and which parts are **locally recoverable** from the stream-json wire. The authoritative, per-class breakdown (with recoverability tags **[L]** local / **[MA]** managed-agents-only / **[?]** unconfirmed) is [`docs/official-adapter-analysis.md`](../official-adapter-analysis.md) §"Lossiness" — **it is not a fixed count** (re-derived; heterogeneous). The **local-recoverable, additive** classes this fork surfaces: / 官方适配器是**最小公约数**翻译器：ACP 本身对，但它把一批 Claude 专有富信息类当 no-op 丢弃（一句 `// Todo: process via status api` 注释盖过其中 5 类；另有几类是无注释 no-op）。我们的逆向精确定位了哪些被丢、哪些能从 stream-json 线上**本地恢复**。权威的逐类拆解（带可恢复性标记 **[L]** 本地 / **[MA]** 仅托管 / **[?]** 未确认）见 [`docs/official-adapter-analysis.md`](../official-adapter-analysis.md) 的 "Lossiness" 节——**它不是一个固定数字**（重新推导、异质）。本 fork 呈现的**本地可恢复、增量**类：

| Recovered class / 恢复的类 | Stock drops it as / 官方如何丢 | Surfaced via / 经何呈现 |
|---|---|---|
| **Per-model `modelUsage`** | only `contextWindow`; per-model token/cost split discarded | `_meta.claudeCode.usage.perModel` |
| **Cache-token detail (streaming)** | collapsed to one `used` in `usage_update` | `_meta.claudeCode.usage` (streaming split) |
| **Incremental + turn cost** | cost only at turn end, gated on `lastAssistantTotalUsage≠null` — a native suppression **only a fork can ungate** | `_meta.claudeCode.usage.total_cost_usd` |
| **Dropped `system` subtypes** | `api_retry`, `notification`, `plugin_install`, `thinking_tokens`, `model_refusal_fallback`, hook lifecycle, `task_*` → no-op | `agent_message_chunk` (when user-relevant) + `_claude/event` / `_meta.claudeCode.event` |
| **Subagent (Task) prose/reasoning** | only the parent `tool_call` shown; child text/thinking dropped | nested tool_call content + `_meta.claudeCode` |
| **`rate_limit_event`** | opaque `_meta` only, dropped if usage null | surfaced event |
| **`mirror_error` (history-persist ≈ data loss)** | logged only, never surfaced | client-visible warning |
| **ToolKind correctness / content blocks** | no `delete`/`move`; search/fetch/document flattened to one-line text | richer ToolKind + structured content |

Deferred/conditional (not recovered in v1): rewind/fork-by-message (**[L]**, plumbed but partial), the **[?]** top-level messages whose local-wire presence isn't established, and the operator telemetry sink (operator-facing, not ACP). The exact enrichment encoding is [`docs/enrichment-encoding.md`](../enrichment-encoding.md); the `_meta` contract is [`meta-schema.md`](meta-schema.md). / 推迟/有条件（v1 未恢复）：rewind/按消息分叉（**[L]**，已铺管道但部分）、本地线上存在性未确立的 **[?]** 顶层消息、以及 operator 遥测 sink（面向 operator、非 ACP）。精确编码见 [`docs/enrichment-encoding.md`](../enrichment-encoding.md)；`_meta` 契约见 [`meta-schema.md`](meta-schema.md)。

## The `_meta.claudeCode` extras a neutral client ignores / 中立客户端忽略的 `_meta.claudeCode` 扩展

All the recovered richness rides on optional carriers that standard ACP tells a client to ignore when unrecognized — so a stock-minded client sees **nothing new** and keeps working: / 所有恢复的富信息都搭在可选载体上，标准 ACP 告诉客户端遇到不认识的就忽略——所以只认原生的客户端**看不到新东西**、照常工作：

- `agentCapabilities._meta.claudeCode.enhanced` — advertised in `initialize` (`{ usage, events, … }`, `usage`/`events` on by default) so an **enhanced** client opts in; a neutral client never reads it. / 在 `initialize` 通告，供**增强**客户端选用；中立客户端从不读它。
- `_meta.claudeCode.usage` on `usage_update` — rich cost/cache/per-model. / `usage_update` 上的富成本/缓存/按模型。
- `_meta.claudeCode.event` on a chat chunk (Tier-4) and the `_claude/event` **notification** (Tier-3) — surfaced `system` subtypes / lifecycle. / 聊天 chunk 上（Tier-4）与 `_claude/event` **通知**（Tier-3）——呈现的 `system` 子类型/生命周期。
- `_meta.claudeCode.steered` on a `PromptResponse` — the steer-vs-FIFO nuance under a standard `"cancelled"` stopReason. / `PromptResponse` 上的引导-vs-排队细微差别，藏在标准 `"cancelled"` stopReason 之下。
- Client-side `_meta.claudeCode.interrupt: true` on a prompt, and `_meta.claudeCode.options` (server mode strips the `env`/`hooks`/`mcpServers` privilege fields). / prompt 上的 `_meta.claudeCode.interrupt: true`，以及 `_meta.claudeCode.options`（服务器模式剥离 `env`/`hooks`/`mcpServers` 特权字段）。

**Enhanced clients** decode them with the bundled reference helper (`decodeUsageMeta`, `summarizeTurn`, `decodeEventMeta`, `decodeEventNotification`, `decodeSteered`) — see [Capabilities](capabilities.md). A neutral client simply drops every `_meta` and gets clean ACP. / **增强客户端**用随附参考辅助库解码——见 [Capabilities](capabilities.md)。中立客户端直接丢掉每个 `_meta`、得到干净 ACP。

## Beyond parity: what this adds / 超出 parity：新增了什么

Not in the stock adapter at all — each **default-off**: / 官方适配器完全没有的——每项**默认关闭**：

- **Server mode (WS/HTTP):** a long-lived multi-connection listener (auth, session pool, reconnect) instead of one stdio subprocess per client — [Server mode](server-mode.md). / **服务器模式（WS/HTTP）：** 长驻多连接监听器，而非每客户端一个 stdio 子进程。
- **Built-in `web_search`** without Anthropic's billed server tool — [Web search](web-search.md). / **内置 `web_search`**，不开通 Anthropic 计费的服务器工具。
- **Below-SDK stream-json tap (Form-B shim)** for capture/audit/governance — [Below-SDK tap](below-sdk-tap.md). / **SDK 之下的 stream-json 抓取**，用于抓取/审计/治理。
- **Content-free governance telemetry** to an OTEL/HTTP sink — [Telemetry](telemetry.md). / **内容无关的治理遥测**到 OTEL/HTTP sink。
- **Managed-Agents backend (Form C)** as an alternative driver — [Backends](backends.md). / **Managed-Agents 后端（Form C）** 作为可替换 driver。

## Known parity deltas & limitations / 已知 parity 差异与限制

What this fork does **not** reproduce byte-for-byte, or has deferred (summarized from the README *Known limitations & parity deltas* — that is authoritative): / 本 fork **不**逐字节复现、或已推迟的（摘自 README 的 *Known limitations & parity deltas*——那里是权威）：

- The leading `available_commands_update` (its descriptions aren't on the SDK wire) and the PostToolUse hook-diff `tool_call_update` are **not reproduced**. / 开头的 `available_commands_update`（其描述不在 SDK 线上）与 PostToolUse 钩子差异的 `tool_call_update` **不复现**。
- SDK `stop_reason` values pass through **un-mapped** (the golden fixtures settle `end_turn`). / SDK 的 `stop_reason` **未经映射**透传（golden fixtures 结算为 `end_turn`）。
- **Tool-title deltas** for tools not in the golden fixtures: `Bash` empty-command title is `Bash` not `Terminal`; `Grep`/`Task`/`Agent` route through the generic fallback rather than bespoke stock titles; `TodoWrite`/`Task*` emit a `think` tool_call instead of being folded into a `plan`. / **工具标题差异**（不在 golden fixtures 的工具）：`Bash` 空命令标题是 `Bash` 而非 `Terminal`；`Grep`/`Task`/`Agent` 走通用回落而非定制官方标题；`TodoWrite`/`Task*` 发 `think` tool_call 而非折进 `plan`。
- The **permission-request interleave ordering** is driven by the live SDK callback (not the pure reducer) and isn't asserted by a test. / **权限请求交错顺序**由实时 SDK 回调驱动（非纯 reducer），无测试断言。
- **Deep subagent-nesting** fidelity is best-effort (one level tagged + completion surfaced; deeper not guaranteed). / **深层子智能体嵌套**保真度尽力而为（一层打标 + 呈现完成；更深不保证）。
- **Deferred:** `document` structured data → native ACP `resource` (still rides `_meta`); file-state rewind (`rewindFiles`) + checkpointing. / **推迟：** `document` 结构化数据 → 原生 ACP `resource`（仍搭 `_meta`）；文件状态 rewind + 检查点。
- **Managed-Agents backend:** no `fork`, no full `loadSession` history replay, raw `mcpServers` intentionally not consumed (ADR-022). / **Managed-Agents 后端：** 不支持 `fork`、不支持完整 `loadSession` 历史回放，原始 `mcpServers` 有意不消费（ADR-022）。
- **Upstream-tracking tax:** the mapping is pinned to one `claude` build (`FIXTURE_CLAUDE_BUILD`); a different running build logs a one-line drift warning (a warning, not an error) — see [Troubleshooting §2](troubleshooting.md#2-build-drift-warning--构建漂移警告). / **跟踪上游的代价：** 映射钉在某个 `claude` 构建上（`FIXTURE_CLAUDE_BUILD`）；不同的运行时构建会打一行漂移警告（警告、非错误）。

## Legal / 法务

The official adapter is **Apache-2.0**, so forking/extending it is clean — respect its license/notices if used. Build only on public surfaces (`@agentclientprotocol/sdk`, the public Claude Agent SDK, the public ACP spec); do not vendor or ship the extracted Anthropic binary source. / 官方适配器是 **Apache-2.0**，fork/扩展它是干净的——若使用请尊重其许可证/声明。只构建在公开面上；不要 vendor 或随产品发布抽取的 Anthropic 二进制源码。

## See also / 另见

- **Authoritative:** [`docs/official-adapter-analysis.md`](../official-adapter-analysis.md) (what the stock adapter maps & drops, per-class) + [`docs/overview-design.md`](../overview-design.md) (Form A — the fork rationale). / **权威：** 官方适配器分析（逐类映射与丢弃）+ design.md（Form A——fork 原理）。
- [Capabilities](capabilities.md) — the `_meta.claudeCode` extras + the reference helper. / `_meta.claudeCode` 扩展 + 参考辅助库。
- [Getting started](getting-started.md) — install + wire an editor + first turn. / 安装 + 接编辑器 + 第一轮。
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var. / 每个 `CLAUDE_ACP_*` 变量。
- [Troubleshooting](troubleshooting.md) — common failures + fixes. / 常见失败 + 修复。
