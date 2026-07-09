# Design — enhanced ACP agent/server for Claude / 设计——为 Claude 打造的增强版 ACP agent/server

Goal: a **fully-featured** ACP agent for Claude that beats the official adapter on fidelity
(surfaces the local-recoverable dropped classes — see [`official-adapter-analysis.md`](official-adapter-analysis.md))
and adds **operator-grade** capabilities (telemetry, cost, governance, audit), while staying
**ACP-compatible** for neutral clients. Two deployment forms; a recommended hybrid; plus the
agent-vs-server axis.

目标：一个 **功能完整** 的 Claude ACP agent，在保真度上胜过官方 adapter（把本地可恢复的被丢弃类别暴露出来——见 [`official-adapter-analysis.md`](official-adapter-analysis.md)），并加入 **运维级**（operator-grade）能力（遥测、成本、治理、审计），同时对中立 client 保持 **ACP 兼容**。两种部署形态；一个推荐的混合方案；外加 agent-vs-server 这条轴。

## Two delivery forms / 两种交付形态

### Form A — drop-in enriched ACP agent (editor-facing enrichment) / 形态 A——直接替换的增强型 ACP agent（面向编辑器的增强）

A `claude-agent-acp`-compatible executable (same stdio ACP contract) that the editor configures as
its Claude agent. Built by **forking/extending** the official adapter (Apache-2.0; it exports
`runAcp`/`ClaudeAcpAgent`/`toAcpNotifications` as a library). It fills the lossy gaps and rides
`_meta` for Claude-specific extras (neutral clients ignore them; enhanced clients light up).

一个与 `claude-agent-acp` 兼容的可执行文件（相同的 stdio ACP 契约），由编辑器配置为它的 Claude agent。通过 **fork/扩展** 官方 adapter 构建（Apache-2.0；它以库形式导出 `runAcp`/`ClaudeAcpAgent`/`toAcpNotifications`）。它填补有损的缺口，并借助 `_meta` 承载 Claude 特有的附加内容（中立 client 忽略它们；增强型 client 则会点亮）。

- **Pros:** the editor/ACP client *sees* the richer stream; portable; one process; clean license.
- **Cons:** bounded by what the **Agent SDK** exposes (the SDK still abstracts a little); enrichment
  must be ACP-expressible (or `_meta`).

- **优点：** 编辑器/ACP client *能看到* 更丰富的流；可移植；单进程；license 干净。
- **缺点：** 受限于 **Agent SDK** 暴露的内容（SDK 仍会做一点抽象）；增强内容必须能用 ACP 表达（或用 `_meta`）。

### Form B — invisible `CLAUDE_CODE_EXECUTABLE` shim (sub-adapter capture/governance) / 形态 B——隐形的 `CLAUDE_CODE_EXECUTABLE` shim（adapter 之下的捕获/治理）

A stdio wrapper around the `claude` binary (our `proto-sniff`/`cli-proxy` lineage), inserted via
`CLAUDE_CODE_EXECUTABLE`. The editor still talks to the *stock* adapter; we sit on the stream-json
**underneath** it.

一个包裹 `claude` 二进制的 stdio wrapper（出自我们的 `proto-sniff`/`cli-proxy` 血统），经由 `CLAUDE_CODE_EXECUTABLE` 插入。编辑器仍然与 *原装*（stock）adapter 对话；我们坐在它 **底下** 的 stream-json 上。

- **Pros:** sees **everything** — even what the SDK abstracts (raw control plane, every `system`
  subtype, hook_callback, tengu); zero ACP changes; can enforce policy below the adapter.
- **Cons:** enrichment goes to **our** side-channel (telemetry/audit/governance), not into the
  editor's ACP view; must tolerate stream-json version drift.

- **优点：** 能看到 **一切**——甚至 SDK 抽象掉的东西（原始控制面、每一种 `system` 子类型、hook_callback、tengu）；零 ACP 改动；可以在 adapter 之下强制策略。
- **缺点：** 增强内容流向 **我们的** side-channel（遥测/审计/治理），而不是进入编辑器的 ACP 视图；必须容忍 stream-json 的版本漂移。

### Recommended: hybrid (A ∘ B) — but v1 = A (fork) only / 推荐：混合方案（A ∘ B）——但 v1 = 仅 A（fork）

A thin **fork (A)** for editor-facing fidelity, whose own `CLAUDE_CODE_EXECUTABLE` *can later* point
at our **shim (B)** for the deepest data + a uniform governance/telemetry sink. **Decided: v1 forks
the mapping core and re-maps from the SDK stream itself** — wrapping can't fix native fields (e.g.
ungate cost), so it's not a fidelity option. `emitRawSDKMessages` is kept only as the **Tier-0 raw
passthrough** for maximally-Claude-aware clients, *not* as the v1 fidelity source. B (shim) is **v2**
(below-SDK depth + governing a stock adapter we don't control).

一个用于面向编辑器保真度的轻量 **fork（A）**，它自己的 `CLAUDE_CODE_EXECUTABLE` *以后可以* 指向我们的 **shim（B）**，以获得最深的数据 + 一个统一的治理/遥测 sink。**已决定：v1 fork 映射核心，并从 SDK 流本身重新映射**——wrapping 无法修复原生字段（例如解除成本门控），所以它不是一个保真度选项。`emitRawSDKMessages` 只作为面向最大程度感知 Claude 的 client 的 **Tier-0 原始透传** 保留，*而非* v1 的保真度来源。B（shim）是 **v2**（SDK 之下的深度 + 治理一个我们不掌控的原装 adapter）。

## Agent vs server (the deployment axis) / Agent 对比 server（部署轴）

ACP runs **local** (stdio subprocess of the editor) or **remote** (HTTP/WebSocket). Two shapes:

ACP 以 **本地**（编辑器的 stdio 子进程）或 **远程**（HTTP/WebSocket）运行。两种形状：

- **Agent (stdio):** one process per editor; the default ACP local mode. Form A/B as above.
- **Server (WS/HTTP):** a long-lived multi-session, possibly multi-client **ACP-over-WebSocket**
  endpoint. Editors (or a fleet supervisor — cf. neighbors) connect remotely; the server manages a
  pool of Claude sessions, centralizes cost/budget/governance/audit, and can fan out. This is where
  "server" (vs "agent") earns its name: shared policy, shared telemetry, multi-tenant.

- **Agent（stdio）：** 每个编辑器一个进程；ACP 的默认本地模式。形态 A/B 如上。
- **Server（WS/HTTP）：** 一个长期存活的多 session、可能多 client 的 **ACP-over-WebSocket** 端点。编辑器（或一个 fleet supervisor——参见 neighbors）远程连接；server 管理一个 Claude session 池，集中化成本/预算/治理/审计，并且可以 fan out（扇出）。这正是「server」（相对于「agent」）名副其实之处：共享策略、共享遥测、多租户。

The core (ACP↔Claude translation + enrichment) is transport-agnostic; `agent` and `server` are two
front-ends over the same engine.

核心（ACP↔Claude 翻译 + 增强）与传输无关；`agent` 和 `server` 是同一个引擎之上的两种前端。

## What "enhanced" means — feature set / 「enhanced」意味着什么——特性集

Grouped; each maps to a gap or a new operator capability.

分组呈现；每一项都对应一个缺口或一项新的运维方能力。

### Fidelity (recover the local-recoverable dropped classes) / 保真度（恢复本地可恢复的被丢弃类别）
- **Rich usage/cost** via `usage_update._meta.claudeCode.usage`: per-model breakdown, cache
  read/creation tokens, incremental (not just turn-end) cost, `total_cost_usd`.
- **Surface dropped `system` subtypes**: `api_retry`, `notification`, `plugin_install`,
  `rate_limit_event`, hook lifecycle (`hook_started/progress/response`), `task_*`,
  `model_refusal_fallback` → `agent_message_chunk` (when user-relevant) and/or
  `_meta.claudeCode.event`.
- **Subagent (Task) transparency**: surface child reasoning/output (nested tool_call content or
  `_meta.claudeCode.subagent`), not just the parent tool_call.
- **`mirror_error` / data-loss** → a real client-visible warning.
- **ToolKind correctness**: emit `delete`/`move`; structured content for search/fetch/document.
- **Rewind/fork-by-message**: expose the plumbed `messageIdToUuid` mapping.

- **丰富的用量/成本**，经由 `usage_update._meta.claudeCode.usage`：per-model 分解、cache read/creation token、增量（而不仅是 turn 末尾）成本、`total_cost_usd`。
- **暴露被丢弃的 `system` 子类型**：`api_retry`、`notification`、`plugin_install`、`rate_limit_event`、hook 生命周期（`hook_started/progress/response`）、`task_*`、`model_refusal_fallback` → `agent_message_chunk`（当与用户相关时）和/或 `_meta.claudeCode.event`。
- **Subagent（Task）透明度**：暴露子代理的推理/输出（嵌套的 tool_call 内容或 `_meta.claudeCode.subagent`），而不仅是父 tool_call。
- **`mirror_error` / 数据丢失** → 一个真正对 client 可见的警告。
- **ToolKind 正确性**：发出 `delete`/`move`；为 search/fetch/document 提供结构化内容。
- **Rewind/按消息 fork**：暴露那个已接线的 `messageIdToUuid` 映射。

### Operator capabilities (our position enables) / 运维方能力（我们的站位使之成为可能）
- **Telemetry sink**: structured per-turn metrics (cost, tokens, ttft, tool counts, retries) to a
  pluggable exporter (file/OTEL/HTTP). Centralized in server mode.
- **Budget/quota governance**: per-session/user cost caps from accumulated `total_cost_usd` →
  `interrupt` (or deny further turns) on breach.
- **Tool-permission policy**: a central policy layer over `can_use_tool`/`request_permission`
  (allowlists, path sandboxing, secret-scrub of tool input, deny network) independent of the
  client's choices — and it can offer the missing `reject_always`.
- **Audit log**: tamper-evident transcript (prompts, tool calls + inputs, results, decisions) at the
  wire, independent of the editor.
- **Redaction / DLP**: scrub secrets/PII from tool I/O and (optionally) prompts.

- **遥测 sink**：把结构化的 per-turn 指标（成本、token、ttft、工具计数、重试）送往一个可插拔的导出器（file/OTEL/HTTP）。在 server 模式下集中化。
- **预算/配额治理**：从累积的 `total_cost_usd` 得出 per-session/user 的成本上限 → 一旦突破就 `interrupt`（或拒绝后续 turn）。
- **工具权限策略**：一个在 `can_use_tool`/`request_permission` 之上的中央策略层（allowlist、路径沙箱、工具输入的密钥擦除、拒绝网络），独立于 client 的选择——而且它可以提供缺失的 `reject_always`。
- **审计日志**：在 wire 层记录防篡改的记录（prompt、工具调用 + 输入、结果、裁决），独立于编辑器。
- **脱敏 / DLP**：从工具 I/O 以及（可选地）prompt 中擦除密钥/PII。

### Capability negotiation / 能力协商
Advertise `agentCapabilities._meta.claudeCode.enhanced = { usage, events, subagent, governance,
audit, version }` in `initialize` so enhanced clients opt in; everything degrades gracefully to
plain ACP.

在 `initialize` 中通告 `agentCapabilities._meta.claudeCode.enhanced = { usage, events, subagent, governance, audit, version }`，让增强型 client 选择加入；一切都优雅地降级为普通 ACP。

## Engine shape (transport-agnostic core) / 引擎形状（与传输无关的核心）

```
                 ┌────────────────── enhanced engine ──────────────────┐
ACP front-end ──▶│ ACP↔Claude translate (fork of official mapping)      │
(stdio | WS)     │   + enrichment (fill gaps, _meta)                    │──▶ Claude Agent SDK ──▶ [shim?] ──▶ claude binary
                 │   + governance (permission/budget policy)            │
                 │   + telemetry/audit (sinks)                          │
                 └─────────────────────────────────────────────────────┘
```

- **Front-end**: `agent` (stdio NDJSON, like stock) or `server` (ACP-over-WS).
- **Translate**: reuse/extend the official `toAcpNotifications` mapping (or our own off
  `emitRawSDKMessages`).
- **Enrichment / governance / telemetry**: middleware stages over the bidirectional message stream
  — the same conceptual pipeline as `proto-sniff`, now productized.
- **Driver**: the Claude Agent SDK; optionally with a `CLAUDE_CODE_EXECUTABLE` shim (Form B) for
  below-SDK depth.

- **前端**：`agent`（stdio NDJSON，与原装一样）或 `server`（ACP-over-WS）。
- **翻译**：复用/扩展官方的 `toAcpNotifications` 映射（或我们自己基于 `emitRawSDKMessages` 的映射）。
- **增强 / 治理 / 遥测**：在双向消息流之上的中间件阶段——与 `proto-sniff` 相同的概念性流水线，如今被产品化。
- **驱动**：Claude Agent SDK；可选地带一个 `CLAUDE_CODE_EXECUTABLE` shim（形态 B）以获得 SDK 之下的深度。

## Open design questions (resolve during spec) / 待解的设计问题（在 spec 阶段敲定）
- v1 fidelity source: `emitRawSDKMessages` (simplest, SDK-bounded) vs a Form-B shim (deepest)?
- `_meta` schema/namespace stability (`_meta.claudeCode.*`) and a typed client helper.
- Server-mode auth/multi-tenancy and session isolation.
- How much to *fork* vs *wrap* the official adapter (track upstream vs own the mapping).

- v1 的保真度来源：`emitRawSDKMessages`（最简单、受 SDK 边界限制）对比 Form-B shim（最深）？
- `_meta` schema/命名空间的稳定性（`_meta.claudeCode.*`）以及一个带类型的 client helper。
- Server 模式的 auth/多租户以及 session 隔离。
- 对官方 adapter *fork* 还是 *wrap* 各占多少（跟随上游 vs 拥有映射）。

## Backend drivers (pluggable) — and where Managed Agents fits / 后端驱动（可插拔）——以及 Managed Agents 的位置

The engine's **driver** (what actually runs the Claude turn) is conceptually swappable; the
front-end + enrichment/governance/telemetry middleware sit **above** it and are driver-agnostic.
**v1 builds Local-SDK concretely and does NOT define the `Driver` interface** — the abstraction is
*derived from a 2nd backend when one is actually built* (Local-SDK's synchronous `can_use_tool`
callback and MA's async `requires_action` don't share a clean signature; abstracting against beta MA
before shipping the stable local path would re-create the very lowest-common-denominator flattening
this project exists to fix). The drivers below are the *candidates*, not a settled interface:

引擎的 **驱动**（真正运行 Claude turn 的东西）在概念上可替换；前端 + 增强/治理/遥测中间件坐在它 **之上**，与驱动无关。**v1 具体地构建 Local-SDK，并且不定义 `Driver` 接口**——这个抽象是 *在真正构建出第二个后端时才从中推导出来的*（Local-SDK 的同步 `can_use_tool` 回调与 MA 的异步 `requires_action` 没有共享一个干净的签名；在稳定的本地路径交付之前就针对 beta 版 MA 做抽象，会重新制造出本项目存在正是为了修复的那种最低公分母式的抹平）。下面的驱动是 *候选项*，而非一个定型的接口：

| Driver | Runs the loop | Source profile |
|---|---|---|
| **Local-SDK** (default) | local `@anthropic-ai/claude-agent-sdk` → `claude` binary (stream-json), optional Form-B shim | richest-but-lossy-via-SDK; we *recover* dropped data |
| **Managed-Agents (cloud)** = **Form C** | Anthropic-hosted session over `/v1/sessions` + SSE | already structured (native per-model usage, `session.status_*` lifecycle); we mostly *map*, less to recover |
| **Local-MA** | `claude-remote-3rd/sessions` server (MA wire, executes via local stream-json) | a deterministic local substrate for tests/governance |

**Managed Agents is a backend driver, not a sink.** A *sink* (spec §7, Tier 5) is a telemetry/audit
*destination*; MA is a turn *source/backend*. Folding it in = a third `Driver` implementation, so
the same `_meta` enrichment + governance + telemetry apply whether a turn ran locally or in the
cloud. Notably MA's wire is *less* lossy (it emits per-model usage + explicit lifecycle natively),
which exercises the tiered encoding from the "map rich" rather than "recover dropped" direction.
Full analysis: [`managed-agents-and-acp.md`](managed-agents-and-acp.md) (Form C + the 3-layer stack
+ the third interception altitude). The `claude-remote-3rd/sessions` server itself *is* a governance seam at
the MA altitude and can **feed** a sink.

**Managed Agents 是一个后端驱动，而不是一个 sink。** 一个 *sink*（spec §7，Tier 5）是一个遥测/审计 *目的地*；MA 是一个 turn *来源/后端*。把它折进来 = 第三个 `Driver` 实现，于是无论一个 turn 是本地跑还是云端跑，相同的 `_meta` 增强 + 治理 + 遥测都适用。值得注意的是 MA 的 wire *更少* 有损（它原生发出 per-model 用量 + 显式生命周期），这从「map rich（映射丰富数据）」而非「recover dropped（恢复被丢弃数据）」的方向锻炼了分层编码。完整分析：[`managed-agents-and-acp.md`](managed-agents-and-acp.md)（Form C + 三层栈 + 第三个拦截高度）。`claude-remote-3rd/sessions` server 本身 *就是* 一个处于 MA 高度的治理接缝，并且可以 **喂给** 一个 sink。

## Modularity & observability (implementation principle) / 模块化与可观测性（实现原则）

The implementation MUST be modular for correctness-checking, debugging, observability, and
extensibility:

为了正确性检查、调试、可观测性和可扩展性，实现 **必须** 是模块化的：

- **Seams as interfaces**: `Frontend` (agent/server), `Driver` (local-SDK / MA / local-MA),
  `Mapper` (SDK/MA event → ACP + `_meta`, one handler per source type — testable in isolation),
  `Middleware` (ordered, composable stages: governance · redaction · telemetry · audit),
  `Sink` (telemetry/audit exporters). Each is a small unit with golden/unit tests.
- **One handler per message type/subtype** (no mega-switch) → per-type fixtures, easy to add a new
  subtype without touching others.
- **Built-in observability**: a `proto-sniff`-style structured trace of every inbound/outbound frame
  + middleware decision (debug flag), so the pipeline is inspectable end-to-end; the enrichment
  `_meta` is itself a form of self-observation.
- **Deterministic reducer core** `(state, message) → (state', acpFrames[])` — pure (no I/O,
  replayable against recorded captures) but **explicitly stateful per session**: the state (dedup
  buffer for streamed-vs-consolidated messages, usage accumulator, `messageIdToUuid`,
  tool-use→result correlation) is a first-class, named, tested artifact. Per-type handlers are pure
  functions of `(message, state)` — *not* stateless maps (cross-message dedup is a fold, not a map).
- **Extensibility**: new driver / new `_meta` field / new policy = add a module, not edit a monolith.

- **接缝即接口**：`Frontend`（agent/server）、`Driver`（local-SDK / MA / local-MA）、`Mapper`（SDK/MA event → ACP + `_meta`，每种来源类型一个 handler——可隔离测试）、`Middleware`（有序、可组合的阶段：governance · redaction · telemetry · audit）、`Sink`（遥测/审计导出器）。每一个都是一个带 golden/单元测试的小单元。
- **每种消息类型/子类型一个 handler**（没有巨型 switch）→ per-type fixture，无需触碰其他就能轻松加一个新子类型。
- **内建可观测性**：一个 `proto-sniff` 风格的、对每一个入站/出站帧 + 中间件裁决的结构化 trace（debug flag），从而整条流水线端到端可检视；增强用的 `_meta` 本身就是一种自我观测形式。
- **确定性 reducer 核心** `(state, message) → (state', acpFrames[])`——纯函数（无 I/O、可对录制的捕获重放），但 **每个 session 显式有状态**：其状态（streamed-vs-consolidated 消息的去重缓冲、用量累加器、`messageIdToUuid`、tool-use→result 关联）是一个一等的、命名的、有测试的产物。按类型的 handler 是 `(message, state)` 的纯函数——*而非* 无状态映射（跨消息去重是一个 fold，而不是一个 map）。
- **可扩展性**：新驱动 / 新 `_meta` 字段 / 新策略 = 加一个模块，而不是编辑一个巨石。
