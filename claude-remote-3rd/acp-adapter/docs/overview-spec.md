# Spec — enhanced ACP agent/server for Claude / Spec——面向 Claude 的增强版 ACP agent/服务端

Status: draft v0.1 (post-PoC). Audience: implementers. Builds on [`overview-design.md`](overview-design.md), [`official-adapter-analysis.md`](official-adapter-analysis.md), the validated [`../poc/RESULTS.md`](../poc/RESULTS.md), and the protocol foundations in [`../../../exp/cc-internals/reports/`](../../../exp/cc-internals/reports).

状态：draft v0.1（PoC 之后）。读者：实现者。本文建立在 [`overview-design.md`](overview-design.md)、[`official-adapter-analysis.md`](official-adapter-analysis.md)、已验证的 [`../poc/RESULTS.md`](../poc/RESULTS.md)，以及 [`../../../exp/cc-internals/reports/`](../../../exp/cc-internals/reports) 中的协议基础之上。

## 1. Goals / non-goals / 目标与非目标

> **Scope (decided):** **v1 = "the faithful adapter"** — a *forked* stdio agent with fidelity (rich usage/cost + low-risk gaps) + a reference helper. Governance, telemetry/audit, the shim, server mode, and the Managed-Agents/Local-MA drivers are **v2** (a separate operator product). See [`overview-plan.md`](overview-plan.md#mvp-cut-decided). This spec describes the full system; each section is tagged **[v1]** / **[v2]**.

> **范围（已决定）：** **v1 =「忠实适配器」**——一个 *fork 出来的* stdio agent，带保真度（丰富的用量/成本 + 低风险缺口）+ 一个参考 helper。治理、遥测/审计、shim、服务端模式，以及 Managed-Agents/Local-MA 驱动都属于 **v2**（一个独立的运维方产品）。见 [`overview-plan.md`](overview-plan.md#mvp-cut-decided)。本 spec 描述完整系统；每一节都标注了 **[v1]** / **[v2]**。

**Goals**
- **[v1]** A fully ACP-compliant Claude agent that is **strictly more faithful** than the stock adapter (recovers the local-recoverable dropped classes — see [`official-adapter-analysis.md`](official-adapter-analysis.md), not a fixed "12").
- **[v2]** Adds **operator capabilities** (telemetry, cost/budget, permission policy, audit, redaction).
- **[v1]** **Graceful degradation**: a neutral ACP client (Zed, etc.) sees correct, standard ACP; an *enhanced* client opts into extras via `_meta.claudeCode` + a shipped reference helper.
- **[v1]** Front-end: **agent** (stdio). **[v2]** **server** (ACP-over-WebSocket, multi-session).
- **[v1]** Build by **forking** the stock mapping core (the only way to fix native fields like cost). **[v2]** Optional **Form-B shim** for below-SDK depth.

**目标**
- **[v1]** 一个完全符合 ACP 的 Claude agent，**严格地比 stock adapter 更忠实**（恢复那些本地可恢复的被丢弃类别——见 [`official-adapter-analysis.md`](official-adapter-analysis.md)，而非固定的「12」个）。
- **[v2]** 增加 **运维方能力**（遥测、成本/预算、权限策略、审计、脱敏）。
- **[v1]** **优雅降级**：一个中立的 ACP client（Zed 等）看到正确的、标准的 ACP；一个 *增强* client 经由 `_meta.claudeCode` + 随附的参考 helper 主动选用额外能力。
- **[v1]** 前端：**agent**（stdio）。**[v2]** **server**（ACP-over-WebSocket，多 session）。
- **[v1]** 通过 **fork** stock 映射核心来构建（这是修复 cost 等原生字段的唯一途径）。**[v2]** 可选的 **Form-B shim**，用于 SDK 之下的深度。

**Non-goals**
- Not a new protocol: we ride ACP + its `_meta` extension mechanism, never break neutral clients.
- Not bypassing Anthropic safety/permissions; governance is **operator-side** policy over agents you run.
- Not shipping extracted binary source (build on public SDK + public ACP SDK + documented protocol).
- **No premature abstraction**: v1 is **Local-SDK concrete**; the `Driver` interface is derived from a 2nd backend when one is actually built, not designed up front.

**非目标**
- 不是一个新协议：我们搭载 ACP + 它的 `_meta` 扩展机制，绝不破坏中立 client。
- 不绕过 Anthropic 的安全/权限；治理是 **运维方一侧** 对你所运行的 agent 施加的策略。
- 不发布反编译出的 binary 源码（构建在公开 SDK + 公开 ACP SDK + 有文档的协议之上）。
- **不做过早抽象**：v1 是 **Local-SDK 具体实现**；`Driver` 接口在真正构建出第二个后端时才从中推导，而非提前设计。

## 2. Architecture / 架构

```
            ┌───────────────────────── enhanced engine ─────────────────────────┐
ACP client →│ front-end:  agent (stdio NDJSON)  |  server (WS/HTTP, multi-session)│
            │ ── inbound:  ACP → SDK (promptToClaude+)                            │
            │ ── driver:   @anthropic-ai/claude-agent-sdk  ──▶ [Form-B shim?] ──▶ claude binary
            │ ── outbound: SDK → ACP (enriched mapping)                           │
            │ ── middleware pipeline (ordered, pluggable):                        │
            │      governance(permission, budget) · redaction · telemetry · audit │
            └───────────────────────────────────────────────────────────────────┘
```

- **Engine** is transport-agnostic. `agent`/`server` are thin front-ends that hand an ACP `Connection` to the engine.
- **Mapping**: extend the stock `toAcpNotifications`/`runConsumer` (fork) — OR consume the raw SDK stream (`emitRawSDKMessages`, proven in PoC) and map ourselves. v1: **fork** (most control, keeps ACP semantics the editor already understands).
- **Middleware**: a small ordered pipeline that sees every inbound/outbound frame + control callback; stages can observe, mutate, inject, deny. (Generalizes `proto-sniff`.)
- **Form-B shim**: optional; when configured, the engine sets `CLAUDE_CODE_EXECUTABLE` to our stream-json tap for below-SDK depth + governance of even non-SDK internals.
- **Pluggable `Driver`**: the turn backend is one swappable module — **Local-SDK** (default, →binary, optional shim), **Managed-Agents** cloud (Form C), or **Local-MA** (`claude-remote-3rd/sessions`). Everything above the driver (mapping, middleware, sinks) is driver-agnostic. See [`overview-design.md`](overview-design.md#backend-drivers-pluggable--and-where-managed-agents-fits).
- **Modularity is a requirement, not a nicety** — `Frontend`/`Driver`/`Mapper`/`Middleware`/`Sink` are interfaces; one mapping handler per message type (no mega-switch); a pure deterministic mapping core replayable against `proto-sniff --jsonl` captures; built-in structured tracing. Rationale: correctness-checking, debugging, observability, extensibility (see `overview-design.md` §Modularity).

- **Engine（引擎）** 与传输无关。`agent`/`server` 是薄前端，把一个 ACP `Connection` 交给引擎。
- **Mapping（映射）**：扩展 stock 的 `toAcpNotifications`/`runConsumer`（fork）——或者消费原始 SDK 流（`emitRawSDKMessages`，已在 PoC 中验证）并自己映射。v1：**fork**（控制力最强，保留编辑器已经理解的 ACP 语义）。
- **Middleware（中间件）**：一条小型的有序流水线，看到每一个入站/出站帧 + 控制回调；各阶段可以观察、改写、注入、拒绝。（是 `proto-sniff` 的泛化。）
- **Form-B shim**：可选；一旦配置，引擎会把 `CLAUDE_CODE_EXECUTABLE` 设为我们的 stream-json tap，以获得 SDK 之下的深度 + 甚至对非 SDK 内部的治理。
- **可插拔的 `Driver`**：这个 turn 后端是一个可替换的模块——**Local-SDK**（默认，→binary，可选 shim）、**Managed-Agents** 云端（Form C），或 **Local-MA**（`claude-remote-3rd/sessions`）。driver 之上的一切（映射、中间件、sink）都与 driver 无关。见 [`overview-design.md`](overview-design.md#backend-drivers-pluggable--and-where-managed-agents-fits)。
- **模块化是一项要求，而非一种锦上添花**——`Frontend`/`Driver`/`Mapper`/`Middleware`/`Sink` 都是接口；每种消息类型一个映射 handler（没有巨型 switch）；一个纯粹的、确定性的映射核心，可针对 `proto-sniff --jsonl` 捕获重放；内建结构化 tracing。理由：正确性检查、调试、可观测性、可扩展性（见 `overview-design.md` §Modularity）。

### 2a. Cross-cutting concerns (named, because they don't fit the linear pipe) / 横切关注点（单独命名，因为它们不适合塞进线性流水线）
- **Cancellation/interrupt** — one model spanning Frontend (`session/cancel`), Middleware (budget breach → `interrupt`), Driver (turn `AbortSignal`), and the permission round-trip (`cancelled` outcome). Defined once; threaded, not re-invented per layer.
- **Error taxonomy** — a table mapping each source (ACP error, SDK error, MA HTTP, shim version-drift, governance denial) → an ACP error code + optional `_meta.claudeCode.error{kind}`. No ad-hoc throws.
- **`SessionStore` seam** — owns per-session state (the reducer state: dedup buffer, usage accumulator, `messageIdToUuid`, tool correlation; plus `session/load|resume|fork` history). A first-class seam, not "lives in the engine" — load-bearing for rewind/fork and (v2) server mode.
- **[v2] Backpressure** — per-tenant WS send buffers + subprocess fan-out ceiling (server mode).

- **取消/中断（Cancellation/interrupt）**——一个横跨 Frontend（`session/cancel`）、Middleware（预算超限 → `interrupt`）、Driver（turn 的 `AbortSignal`）以及权限往返（`cancelled` 结果）的统一模型。定义一次；贯穿各层，而非每层各自重造。
- **错误分类（Error taxonomy）**——一张表，把每个来源（ACP 错误、SDK 错误、MA HTTP、shim 版本漂移、治理拒绝）→ 映射到一个 ACP 错误码 + 可选的 `_meta.claudeCode.error{kind}`。没有临时的 throw。
- **`SessionStore` 接缝**——拥有 per-session 状态（reducer 状态：去重缓冲、用量累加器、`messageIdToUuid`、工具关联；外加 `session/load|resume|fork` 历史）。一个一等接缝，而非「住在引擎里」——对 rewind/fork 以及（v2）服务端模式是承重的。
- **[v2] 背压（Backpressure）**——per-tenant 的 WS 发送缓冲 + 子进程 fan-out 上限（服务端模式）。


## 3. Capability negotiation / 能力协商

In `initialize` response, augment `agentCapabilities._meta.claudeCode`:

在 `initialize` 响应中，扩充 `agentCapabilities._meta.claudeCode`：
```jsonc
{ "enhanced": {
    "version": 3,             // integer; +1 on any additive _meta.claudeCode change
    "usage": true,        // rich usage/cost via usage_update._meta
    "events": true,       // dropped system subtypes surfaced
    "subagent": true,     // Task/subagent transparency
    "rewind": true,       // session/fork accepts _meta.claudeCode.rewind (gap 8)
    "governance": true,   // server/operator policy active
    "audit": true,
    "rawSdk": true        // _claude/sdkMessage opt-in available
} }
```
Clients that don't read `_meta` ignore it; enhanced clients gate UI on these flags. The engine MUST function fully if the client advertises no enhanced capability (pure ACP path).

不读 `_meta` 的 client 会忽略它；增强 client 则用这些 flag 来门控 UI。即使 client 没有声明任何增强能力（纯 ACP 路径），引擎也 **必须** 完整工作。

## 4. `_meta` extension schema / `_meta` 扩展 schema

> Full encoding strategy + the loss/trade-off account: [`enrichment-encoding.md`](enrichment-encoding.md) (the 6-tier rule for projecting rich Claude info onto ACP).

> 完整的编码策略 + 损失/权衡说明：[`enrichment-encoding.md`](enrichment-encoding.md)（把丰富的 Claude 信息投影到 ACP 上的 6 层规则）。

**ACP gives three sanctioned, opt-in extension axes** (overview: *"Add custom data using `_meta` fields"*, *"Create custom methods by prefixing their name with underscore (`_`)"*, *"Advertise custom capabilities during initialization"*; ACP reuses MCP's JSON conventions):
1. **`_meta` sidecar** — an open object for arbitrary custom keys, attachable to messages (capabilities, `session/update`, `tool_call`, `usage_update`, `request_permission`, …). Receivers ignore unknown keys → carries *optional rich info only interested clients read*. (Empirically confirmed: our PoC received `agentCapabilities._meta.claudeCode.promptQueueing`, and the stock adapter already uses `_meta._claude/origin`, `_meta._claude/rateLimit`, `_meta.terminal_info`.) Namespacing (per ACP/MCP): use a single vendor-namespaced root object `_meta.claudeCode` (ACP's nested-vendor form); avoid the reserved keys `traceparent`/`tracestate`/`baggage`; additive + versioned. Consumer = a shipped **typed reference helper** (decided), so the schema has a concrete reader and isn't write-only.
2. **Custom methods/notifications** — `_`-prefixed JSON-RPC methods (e.g. the stock `_claude/sdkMessage` raw feed) for whole new messages a neutral client never invokes.
3. **Custom capabilities in `initialize`** — advertise availability so only interested clients opt in (§3).

**ACP 给出三条经过认可的、opt-in 的扩展轴**（概览：*「Add custom data using `_meta` fields」*、*「Create custom methods by prefixing their name with underscore (`_`)」*、*「Advertise custom capabilities during initialization」*；ACP 复用了 MCP 的 JSON 约定）：
1. **`_meta` sidecar（挂载）**——一个开放对象，用于任意自定义键，可附加到各种消息上（capabilities、`session/update`、`tool_call`、`usage_update`、`request_permission`……）。接收方忽略未知键 → 携带 *只有感兴趣的 client 才读的可选丰富信息*。（已凭经验确认：我们的 PoC 收到了 `agentCapabilities._meta.claudeCode.promptQueueing`，而 stock adapter 已经在用 `_meta._claude/origin`、`_meta._claude/rateLimit`、`_meta.terminal_info`。）命名空间（依 ACP/MCP）：使用单一的、带 vendor 命名空间的根对象 `_meta.claudeCode`（ACP 的嵌套 vendor 形式）；避开保留键 `traceparent`/`tracestate`/`baggage`；只增 + 带版本。消费方 = 一个随附的 **带类型的参考 helper**（已决定），从而这个 schema 有一个具体的读取方、不是只写不读。
2. **自定义方法/通知**——以 `_` 前缀命名的 JSON-RPC 方法（例如 stock 的 `_claude/sdkMessage` 原始 feed），用于中立 client 从不调用的全新消息。
3. **`initialize` 中的自定义 capability**——声明可用性，从而只有感兴趣的 client 才 opt in（§3）。

So the `_meta.claudeCode.*` plan below is the *intended* ACP extension mechanism, not a workaround: neutral clients ignore it; enhanced clients self-select.

因此下面的 `_meta.claudeCode.*` 方案是 ACP *本就设计好的* 扩展机制，而非绕行手段：中立 client 忽略它；增强 client 自我选用。

**Namespace:** a single vendor-namespaced root object **`_meta.claudeCode`** (ACP's nested-vendor form, like its `"zed.dev": {…}` example). This is *our* namespace — it does **not** "align with" the stock adapter's slash-style keys (`_claude/origin`, `_claude/rateLimit`); we *read* those but our additions live under `_meta.claudeCode`. **Reserved root `_meta` keys** (`traceparent`, `tracestate`, `baggage`) are off-limits. Rules: additive only; versioned by `enhanced.version`; every payload optional and ignorable. Core shapes:

**命名空间：** 单一的、带 vendor 命名空间的根对象 **`_meta.claudeCode`**（ACP 的嵌套 vendor 形式，像它的 `"zed.dev": {…}` 例子）。这是 *我们的* 命名空间——它 **并不** 与 stock adapter 的斜杠风格键（`_claude/origin`、`_claude/rateLimit`）「对齐」；我们 *读取* 那些，但我们新增的内容住在 `_meta.claudeCode` 之下。**保留的根 `_meta` 键**（`traceparent`、`tracestate`、`baggage`）不可占用。规则：只增；由 `enhanced.version` 版本化；每个 payload 都可选、可忽略。核心形状：

- **Rich usage** on `usage_update` — **split by availability** (mid-stream `usage_update` knows only token counts; the rest is turn-final, on the last `usage_update`/prompt response):
  ```jsonc
  "_meta": { "claudeCode": { "usage": {
    "final": false,                                  // false = mid-stream (tokens only)
    "model": "claude-opus-4-8",
    "input_tokens": 32804, "output_tokens": 10,
    "cache_read_input_tokens": 0, "cache_creation_input_tokens": 43051,
    // --- the following are TURN-FINAL only (final:true) ---
    "total_cost_usd": 0.433,
    "service_tier": "standard", "inference_geo": "global",
    "perModel": { "<model>": { "...": "..." } }      // from result.modelUsage
  } } }
  ```
  (The *turn-total* cache split already reaches neutral clients via the `session/prompt` response `usage`; what's recovered here is the streaming breakdown + per-model + ungated/incremental cost.)
- **Surfaced events** (dropped subtypes) as their own notification with `_meta.claudeCode.event = { kind: "api_retry"|"notification"|"plugin_install"|"rate_limit"|"hook_started"|"hook_response"|"task_*"|"model_refusal_fallback"|"mirror_error", data: {...} }`. User-relevant ones (notification, mirror_error, rate_limit) ALSO emit an `agent_message_chunk` so neutral clients see them.
- **Subagent transparency** (v1.1 gap 5): tool_call/tool_call_update that originate inside a Task subagent (`parent_tool_use_id≠null`) are tagged `_meta.claudeCode.subagent = { parentToolUseId, agentType, taskId }` so a client can attribute them to the parent Task. The subagent's prose is NOT a separate frame: no streamed child text/thinking was observed on the wire (it is delivered inside the Task `tool_result` under `_meta.claudeCode.content`, Stage 3.1); the stream path drops any streamed subagent prose defensively (so it can't leak as a top-level chunk) — revisit nesting only if a future capture shows streamed subagent text. Task completion/usage is surfaced as a Tier-3 `task_notification` `_claude/event`.
- **Governance decisions**: on `request_permission`/auto-decisions, `_meta.claudeCode.policy = { rule, decision, reason }` for audit visibility.

核心形状（中文说明，对应上方各条）：
- **Rich usage（丰富的用量）** 挂在 `usage_update` 上——**按可得性拆分**（mid-stream 的 `usage_update` 只知道 token 计数；其余是 turn-final 的，在最后一个 `usage_update`/prompt 响应上，见上方 `jsonc` 代码块）。（*turn-total* 的缓存拆分已经通过 `session/prompt` 响应的 `usage` 到达中立 client；这里恢复的是流式细分 + per-model + 未门控/增量的成本。）
- **Surfaced events（暴露的事件）**（被丢弃的子类型）作为它们自己的通知，带 `_meta.claudeCode.event = { kind: "api_retry"|"notification"|"plugin_install"|"rate_limit"|"hook_started"|"hook_response"|"task_*"|"model_refusal_fallback"|"mirror_error", data: {...} }`。用户相关的那些（notification、mirror_error、rate_limit）**同时** 发出一个 `agent_message_chunk`，让中立 client 也能看到。
- **Subagent transparency（子代理透明度）**（v1.1 缺口 5）：起源于某个 Task 子代理内部（`parent_tool_use_id≠null`）的 tool_call/tool_call_update 被打上 `_meta.claudeCode.subagent = { parentToolUseId, agentType, taskId }` 标签，从而 client 能把它们归因到父 Task。子代理的散文 **不是** 一个单独的帧：wire 上没有观察到流式的子文本/thinking（它被投递在 Task 的 `tool_result` 里、位于 `_meta.claudeCode.content` 之下，Stage 3.1）；stream 路径会防御性地丢弃任何流式的子代理散文（这样它不会作为顶层 chunk 泄漏）——只有当未来某次捕获显示出流式子代理文本时才重新考虑嵌套。Task 的完成/用量作为一个 Tier-3 的 `task_notification` `_claude/event` 被暴露。
- **Governance decisions（治理决策）**：在 `request_permission`/自动决策上，`_meta.claudeCode.policy = { rule, decision, reason }`，用于审计可见性。

## 5. Fidelity features (recover the 12 gaps) / 保真度特性（恢复那 12 个缺口）

> 下表整表保留英文原文不译（术语/字段名为准）。

| # | Gap (stock drops) | Enhanced behavior |
|---|---|---|
| 1 | per-model usage | forward `result.modelUsage` → `usage._meta.perModel` |
| 2 | cache-token detail | full cache_creation/cache_read in `usage._meta` (PoC-confirmed fields) |
| 3 | cost only turn-end & gated | incremental cost from stream usage; always emit at result; ungate |
| 4 | dropped `system` subtypes | surface per §4 (`_meta.claudeCode.event` + chunk where relevant) |
| 5 | subagent prose dropped | tag subagent tool-calls `_meta.claudeCode.subagent`; prose via the Task result (3.1); completion via `task_notification` event (per §4) |
| 6 | `rate_limit_event` opaque/gated | always surface as event + chunk |
| 7 | `mirror_error` swallowed | client-visible warning (potential data loss) |
| 8 | rewind/fork-by-message unexposed | expose `messageIdToUuid`; support `session/fork`/rewind by message id |
| 9 | `prompt_suggestion`/`auth_status` dropped | surface suggestions via `_meta`; auth status as event |
| 10 | no `delete`/`move` ToolKind | map `rm`/`mv`/delete-edits → `delete`/`move` |
| 11 | content blocks flattened | structured content for search_result/document/web results, not one-line text |
| 12 | no telemetry stream | §7 telemetry sink |

## 6. Governance  **[v2]** / 治理  **[v2]**

> Config-safety rule: split config into **client-overridable** (model, effort) vs **operator-locked** (policy, budget, audit, redaction, shim). Per-session `_meta.claudeCode.options` may touch only the former — the stock adapter lets a whole SDK `Options` (incl. `env`/`hooks`/`mcpServers`) through per session, which under governance is a **privilege-escalation footgun** (a tenant weakening its own policy); whitelist/disable it. Redaction MUST run **before** any persistent sink (fail-closed for audit).

> 配置安全规则：把配置拆分为 **client 可覆盖**（model、effort）与 **operator 锁定**（policy、budget、audit、redaction、shim）。per-session 的 `_meta.claudeCode.options` 只能触及前者——stock adapter 允许一整个 SDK `Options`（含 `env`/`hooks`/`mcpServers`）按 session 透传，这在治理之下是一个 **提权隐患**（一个租户削弱它自己的策略）；应白名单化/禁用它。脱敏 **必须** 在任何持久化 sink **之前** 运行（审计 fail-closed）。

- **Permission policy** (over `can_use_tool` → `request_permission`): a pluggable policy evaluated before/around the client prompt. Capabilities:
  - allow/deny by tool + matcher (e.g. `Bash(npm test:*)`, path allowlist, deny network tools);
  - **secret/arg scrubbing** of tool input (rewrite `updatedInput`);
  - offer the **missing `reject_always`** option;
  - auto-decide (skip client prompt) per policy, or annotate the client prompt with policy advice.
  - In **server mode**, policy is centralized across sessions/tenants.
- **Budget/quota**: accumulate `result.total_cost_usd` per session/user; on breach → `interrupt` + deny further `session/prompt` with a typed error; expose remaining budget via `_meta`.
- **Redaction/DLP**: scrub secrets/PII from tool I/O (and optionally prompt text inbound) via configurable matchers, before audit/telemetry and before leaving the process.

- **权限策略（Permission policy）**（在 `can_use_tool` → `request_permission` 之上）：一个可插拔的策略，在 client 提示之前/周围求值。能力：
  - 按工具 + matcher 允许/拒绝（例如 `Bash(npm test:*)`、路径白名单、拒绝网络工具）；
  - 对工具输入做 **密钥/参数擦除**（改写 `updatedInput`）；
  - 提供 **缺失的 `reject_always`** 选项；
  - 按策略自动裁决（跳过 client 提示），或给 client 提示附上策略建议。
  - 在 **服务端模式** 下，策略跨 session/租户集中化。
- **预算/配额（Budget/quota）**：按 session/user 累加 `result.total_cost_usd`；超限时 → `interrupt` + 用一个带类型的错误拒绝后续 `session/prompt`；经由 `_meta` 暴露剩余预算。
- **脱敏/DLP（Redaction/DLP）**：经由可配置的 matcher，从工具 I/O（以及可选的入站 prompt 文本）中擦除密钥/PII，在审计/遥测之前、也在离开进程之前完成。

## 7. Telemetry & audit  **[v2]** / 遥测与审计  **[v2]**

- **Telemetry sink** (pluggable: file / OTEL / HTTP): per-turn record `{sessionId, model, ttft_ms, duration_ms, num_turns, tokens{...}, cost_usd, tools:{name:count}, retries, stopReason}` derived from `result` + stream. Reuse OTEL names from the binary where sensible (`claude_code.token.usage`, `claude_code.active_time`, …).
- **Audit log** (append-only, optionally hash-chained): every prompt, tool_call+input, tool_result, permission decision, at the wire. Redaction applied first. Independent of the editor.

- **遥测 sink（Telemetry sink）**（可插拔：file / OTEL / HTTP）：从 `result` + stream 派生出的 per-turn 记录 `{sessionId, model, ttft_ms, duration_ms, num_turns, tokens{...}, cost_usd, tools:{name:count}, retries, stopReason}`。在合理之处复用 binary 的 OTEL 名称（`claude_code.token.usage`、`claude_code.active_time`……）。
- **审计日志（Audit log）**（append-only，可选哈希链式）：在 wire 层记录每一个 prompt、tool_call+input、tool_result、权限决策。先施加脱敏。与编辑器无关。

## 8. Server mode (ACP-over-WebSocket) / 服务端模式（ACP-over-WebSocket）  **[v2 — SHIPPED 2026-07-07; design doc [`ws-http-server/design.md`](ws-http-server/design.md)]**

- Long-lived process exposing ACP over WS/HTTP (ACP's documented remote transport).
- **Session pool**: many concurrent Claude sessions (each its own SDK `query`), keyed by ACP `sessionId`; lifecycle `new/load/resume/fork/close/delete`.
- **Auth/multi-tenancy**: bearer/token per connection; tenant → policy/budget/audit scope.
- **Isolation**: per-session cwd + `CLAUDE_CONFIG_DIR` + intercom namespace; resource caps.
- Same engine + middleware as agent mode; only the front-end transport differs.

- 一个长驻进程，经 WS/HTTP 暴露 ACP（ACP 有文档的远程传输）。
- **Session 池（Session pool）**：许多并发的 Claude session（各自一个 SDK `query`），以 ACP `sessionId` 为键；生命周期 `new/load/resume/fork/close/delete`。
- **Auth/多租户（Auth/multi-tenancy）**：每连接一个 bearer/token；租户 → policy/budget/audit 作用域。
- **隔离（Isolation）**：per-session 的 cwd + `CLAUDE_CONFIG_DIR` + intercom 命名空间；资源上限。
- 与 agent 模式相同的引擎 + 中间件；只有前端传输不同。

## 9. Configuration / 配置

Layered (env < file < per-session `_meta`):
- `CLAUDE_ACP_MODE = agent|server`, `CLAUDE_ACP_PORT` (server).
- `CLAUDE_ACP_SHIM = on|off` (Form B), `CLAUDE_CODE_EXECUTABLE` (real binary).
- `CLAUDE_ACP_POLICY` (path to permission/budget policy), `CLAUDE_ACP_AUDIT` (sink), `CLAUDE_ACP_TELEMETRY` (sink), `CLAUDE_ACP_REDACT` (matchers).
- Pass-through to SDK: model/effort/agent/systemPrompt/mcpServers/hooks via `_meta.claudeCode.options`.

分层（env < file < per-session `_meta`）：
- `CLAUDE_ACP_MODE = agent|server`、`CLAUDE_ACP_PORT`（server）。
- `CLAUDE_ACP_SHIM = on|off`（Form B）、`CLAUDE_CODE_EXECUTABLE`（真实 binary）。
- `CLAUDE_ACP_POLICY`（权限/预算策略的路径）、`CLAUDE_ACP_AUDIT`（sink）、`CLAUDE_ACP_TELEMETRY`（sink）、`CLAUDE_ACP_REDACT`（matcher）。
- 透传给 SDK：经由 `_meta.claudeCode.options` 的 model/effort/agent/systemPrompt/mcpServers/hooks。

## 10. Compatibility & versioning / 兼容性与版本管理

- **ACP**: target `protocol/v1`; degrade to plain ACP when enhanced caps absent. Never emit a non-`_meta` field a neutral client could choke on.
- **Stock adapter**: if forking, pin a known-good version; track upstream (Apache-2.0) and re-verify the mapping each bump. If wrapping via `emitRawSDKMessages`, depend only on that stable-ish hatch.
- **stream-json (Form B)**: version-fragile; gate shim features behind a detected build version; fail open (passthrough) on unknown frames.

- **ACP**：以 `protocol/v1` 为目标；缺少增强 cap 时降级为纯 ACP。绝不发出中立 client 可能噎住的非 `_meta` 字段。
- **Stock adapter**：若 fork，则锚定一个已知良好的版本；跟踪上游（Apache-2.0）并在每次升级时重新验证映射。若经由 `emitRawSDKMessages` 包装，则只依赖那个相对稳定的出口。
- **stream-json（Form B）**：版本脆弱；把 shim 特性门控在一个探测到的 build 版本之后；对未知帧 fail open（透传）。

## 11. Security / trust / legal / 安全 / 信任 / 法律

- Engine sees plaintext (prompts, tool I/O, secrets in results) → treat logs as secrets; redaction before any sink; opt-in raw feeds only.
- Operator-side governance only; do not defeat Anthropic safety.
- Build on public SDKs + documented protocol; do not vendor extracted Anthropic source.

- 引擎看到明文（prompt、工具 I/O、结果中的密钥）→ 把日志当密钥对待；在任何 sink 之前脱敏；原始 feed 一律 opt-in。
- 只做运维方一侧的治理；不破坏 Anthropic 的安全机制。
- 构建在公开 SDK + 有文档的协议之上；不 vendor 反编译出的 Anthropic 源码。

## 12. Testing / 测试

- **Unit**: mapping (SDK message → ACP), `_meta` shapes, policy decisions, budget math, redaction.
- **Golden/contract**: feed recorded SDK message streams (capture via `proto-sniff --jsonl`) → assert ACP output (incl `_meta`). Fixtures from real captures.
- **E2E**: minimal ACP client (`poc/acp-client.mjs` grown up) drives the agent against a real (isolated-namespace) `claude`; assert fidelity + governance.
- **Compat**: run under a neutral ACP client (Zed) — must work with zero `_meta` awareness.
- **Drift**: re-run golden + PoC against each new `claude` build.

- **单元（Unit）**：映射（SDK message → ACP）、`_meta` 形状、策略决策、预算算术、脱敏。
- **Golden/契约（Golden/contract）**：喂入录制的 SDK message 流（经 `proto-sniff --jsonl` 捕获）→ 断言 ACP 输出（含 `_meta`）。fixture 来自真实捕获。
- **E2E**：最小 ACP client（长大后的 `poc/acp-client.mjs`）针对一个真实的（隔离命名空间的）`claude` 驱动 agent；断言保真度 + 治理。
- **兼容（Compat）**：在一个中立 ACP client（Zed）下运行——必须在零 `_meta` 感知下工作。
- **漂移（Drift）**：针对每个新的 `claude` build 重跑 golden + PoC。
