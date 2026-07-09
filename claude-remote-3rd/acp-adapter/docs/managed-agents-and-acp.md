# Managed Agents and ACP — the hosted/remote backend path / Managed Agents 与 ACP——托管/远端后端路径

> **STATUS (2026-06-30): Form C is IMPLEMENTED and proven end-to-end.** The MA-backed ACP driver ships in [`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts) (selected via `CLAUDE_ACP_BACKEND=managed-agents`); the permission control plane it depends on is the `requires_action` machine in [`../../managed-agents-api/cloud-driver/session.ts`](../../managed-agents-api/cloud-driver/session.ts). The full 3-deep stack (editor → ACP → adapter → managed-agents-api → real claude) is verified by **Gate B** [`../test/ma-e2e.test.ts`](../test/ma-e2e.test.ts) (`bun test test/ma-e2e.test.ts` for the free fake-claude full-stack stage; `RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` for the real-claude tail), including the tool-permission round-trip and (backend + adapter halves) client-implemented custom tools. The analysis below is preserved as the design rationale.
>
> **状态（2026-06-30）：Form C 已实现并端到端验证。** MA 支撑的 ACP driver 交付于 [`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts)（经 `CLAUDE_ACP_BACKEND=managed-agents` 选择）；它所依赖的权限控制面是 [`../../managed-agents-api/cloud-driver/session.ts`](../../managed-agents-api/cloud-driver/session.ts) 中的 `requires_action` 状态机。完整的 3 层深栈（editor → ACP → adapter → managed-agents-api → 真实 claude）由 **Gate B** [`../test/ma-e2e.test.ts`](../test/ma-e2e.test.ts) 验证（`bun test test/ma-e2e.test.ts` 跑免费的 fake-claude 全栈阶段；`RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` 跑真 claude 尾），包括工具权限往返以及（后端 + adapter 两半）client 实现的自定义工具。下面的分析作为设计理由被保留。
>
> **Known limitations:** `loadSession`/history replay over the MA backend is best-effort — `getSessionMessages` returns raw MA events, which `replaySessionHistory` currently maps to an *empty* replay (no crash); `fork` throws (no MA primitive); `agent.thinking` text has no MA-spec carrier; deny-resume is fake-verified (allow is live-proven). The ACP client's **fs** capability is wired end-to-end as `editor_read_file`/`editor_write_file` client tools (live-proven: real claude calls them, routed back over ACP to the editor's filesystem). The ACP client's declared **`mcpServers`** configs are deliberately **NOT** consumed (no `--mcp-config` passthrough, no adapter-side MCP-client bridge) — capabilities reach the agent only as curated, named tool wrappers, never raw MCP-server enumeration. See [`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md) ADR-022.
>
> **已知限制：** MA 后端之上的 `loadSession`/历史回放是尽力而为的——`getSessionMessages` 返回原始 MA 事件，`replaySessionHistory` 当前把它映射为一次*空*回放（不崩溃）；`fork` 抛错（无 MA 原语）；`agent.thinking` 文本在 MA 规格里没有载体；deny-resume 是 fake 验证的（allow 已实测证明）。ACP client 的 **fs** capability 被端到端接线为 `editor_read_file`/`editor_write_file` client 工具（已实测：真实 claude 调用它们，经 ACP 路由回编辑器的文件系统）。ACP client 声明的 **`mcpServers`** 配置被**有意不**消费（无 `--mcp-config` 透传，无 adapter 侧的 MCP-client 桥）——capability 只作为精选的、具名的工具包装到达 agent，绝不做原始 MCP-server 枚举。见 [`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md) ADR-022。

> Architecture/protocol analysis (not reverse-engineering). Where **Cloud Managed Agents** (Anthropic's hosted `/v1/sessions` wire) sits relative to **ACP** and to this project, and how the two relate. Companion to [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md) (ACP ↔ local stream-json) — this doc adds the **third edge: ACP ↔ Managed Agents**. MA facts are from the extracted `/claude-api` docs (`refs/claude-code-2.1.175/managed-agents-docs/`, local-only) and a working local MA backend in [`../../managed-agents-api/`](../../managed-agents-api/) that the official SDK drives end-to-end.
>
> 架构/协议分析（非逆向工程）。**Cloud Managed Agents**（Anthropic 托管的 `/v1/sessions` wire）相对于 **ACP** 与本项目的位置，以及二者如何相关。它是 [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)（ACP ↔ 本地 stream-json）的姊妹篇——本文补上**第三条边：ACP ↔ Managed Agents**。MA 的事实来自抽取出的 `/claude-api` 文档（`refs/claude-code-2.1.175/managed-agents-docs/`，仅本地）以及 [`../../managed-agents-api/`](../../managed-agents-api/) 里一个可用的本地 MA 后端，官方 SDK 能端到端驱动它。

## TL;DR / TL;DR

- This project drives **local** Claude: editor → ACP → adapter → Agent SDK → `claude` binary (stream-json). **Managed Agents** is the **hosted/remote sibling** of that bottom layer — Anthropic runs the agent loop + a sandboxed container in the cloud, and you drive it as a client over **HTTP + SSE** (`/v1/sessions`, `…/events`).
- **ACP and Managed Agents are parallel designs at the same layer** (a *session + streaming-events* client↔agent protocol) and are **near-isomorphic** — even more so than ACP↔stream-json, because both have an explicit `Session` object and a remote (HTTP) transport. But neither speaks the other: ACP is the open, vendor-neutral, editor-facing standard; MA is Anthropic's closed, hosted-agent **product API** with cloud-infra primitives ACP has no concept of.
- For this project that means a **third backend path**: a `claude-acp` agent that, instead of (or besides) spawning a local binary, drives a Managed Agents session (`client.beta.sessions.*`). And because [`../../managed-agents-api/`](../../managed-agents-api/) is a local server that *speaks the MA wire but executes via local stream-json*, the whole stack can be stood up on one machine, three protocols deep.

- 本项目驱动的是**本地** Claude：editor → ACP → adapter → Agent SDK → `claude` 二进制（stream-json）。**Managed Agents** 是那个底层的**托管/远端兄弟**——Anthropic 在云端运行 agent loop + 一个沙箱容器，你作为 client 经由 **HTTP + SSE**（`/v1/sessions`、`…/events`）驱动它。
- **ACP 和 Managed Agents 是同一层上的平行设计**（一种*会话 + 流式事件*的 client↔agent 协议），且**近乎同构**——甚至比 ACP↔stream-json 更甚，因为两者都有一个显式的 `Session` 对象和一个远端（HTTP）传输。但两者互不相通：ACP 是开放、厂商中立、面向编辑器的标准；MA 是 Anthropic 封闭的、托管 agent 的**产品 API**，带有 ACP 毫无概念的云基础设施原语。
- 对本项目而言，这意味着一条**第三后端路径**：一个 `claude-acp` agent，它不再（或不仅仅）spawn 一个本地二进制，而是驱动一个 Managed Agents session（`client.beta.sessions.*`）。而由于 [`../../managed-agents-api/`](../../managed-agents-api/) 是一个*讲 MA wire 但经由本地 stream-json 执行*的本地 server，整个栈可以在一台机器上立起来，三层协议之深。

## Three layers, one spine / 三层，一条脊柱

```
ACP              open · vendor-neutral · editor↔agent · JSON-RPC/stdio (local) or HTTP/WS (remote)
                 └ the portable, outermost seam — same for Gemini CLI and any ACP agent
Managed Agents   Anthropic-proprietary · client↔hosted-cloud · HTTP + SSE · /v1/sessions
                 └ remote, loop+sandbox hosted by Anthropic, with environments/vaults/memory/deployments
stream-json      Anthropic-proprietary · SDK↔binary · stdio · richest, version-unstable
                 └ the innermost, drives a LOCAL agent loop (this project's current target)
```

`stream-json` and `Managed Agents` are **the same vendor, two deployments**: local-loop-on-your-box vs hosted-loop-in-cloud. ACP-remote (HTTP/WS) and MA (HTTP/SSE) sit at the **same transport altitude** — the closest pairing of the three — differing only as *open standard* vs *proprietary product API*.

`stream-json` 与 `Managed Agents` 是**同一厂商、两种部署**：本地在你机器上跑的 loop vs 云端托管的 loop。ACP-remote（HTTP/WS）与 MA（HTTP/SSE）处在**同一传输高度**——三者中最接近的一对——区别仅在于*开放标准* vs *专有产品 API*。

## ACP ↔ Managed Agents concept map / ACP ↔ Managed Agents 概念对照

| Concept | ACP | Managed Agents |
|---|---|---|
| handshake / capabilities | `initialize` | (implicit; `anthropic-beta: managed-agents-2026-04-01` header + agent config) |
| new / resume session | `session/new` · `session/load` | `POST /v1/sessions` (`session_…`) · `GET /v1/sessions/{id}` + `…/events` replay |
| send a turn | `session/prompt {prompt: ContentBlock[]}` | `POST …/events {type:"user.message", content:[blocks]}` |
| streaming assistant text | `session/update: agent_message_chunk` | SSE `agent.message` |
| thinking | `agent_thought_chunk` | `agent.thinking` |
| plan | `session/update: plan` | (no first-class plan event; via tools/system) |
| tool announced | `tool_call {kind, status:pending}` | `agent.tool_use` (+ `agent.mcp_tool_use`) |
| tool progress / result | `tool_call_update {status, content[]}` | `agent.tool_result` (+ `agent.mcp_tool_result`) |
| **permission gate** | `session/request_permission {toolCall, options[]}` → `selected`/`cancelled` | `always_ask` → session **idle `requires_action`** → client `user.tool_confirmation` |
| client-implemented tool | MCP / custom tool round-trip | `agent.custom_tool_use` → idle → `user.custom_tool_result` |
| cancel | `session/cancel` → stopReason `cancelled` | `user.interrupt` → `session.status_idle` |
| **turn end** | resp `stopReason ∈ {end_turn, max_tokens, max_turn_requests, refusal, cancelled}` | `session.status_idle.stop_reason ∈ {end_turn, requires_action, retries_exhausted}` |
| usage / cost | `session/update: usage_update {used, size, cost?{amount,currency}}` | `span.model_request_end.model_usage` (input/output/**cache** tokens, per-model) + session `usage` |
| run lifecycle | (prompt resp / updates) | explicit `session.status_running` / `_idle` / `_rescheduled` / `_terminated`, `session.error` |
| file read/write | `fs/read_text_file` · `fs/write_text_file` | runs **inside the hosted sandbox** (no client fs round-trip) |
| terminal | `terminal/*` | `bash` tool inside the sandbox |
| slash commands | `available_commands_update` | (agent `skills` / `tools` config) |

Deepest convergences: **both use `end_turn`** for a normal turn end; the **permission gate** is the same shape (`request_permission` ≈ `requires_action` + `tool_confirmation`); and both reuse Anthropic/MCP content-block JSON.

最深的收敛点：**两者都用 `end_turn`** 表示正常的 turn 结束；**权限门**形状相同（`request_permission` ≈ `requires_action` + `tool_confirmation`）；且两者都复用 Anthropic/MCP 的 content-block JSON。

**MA `stop_reason` → ACP mapping (resolving the `turn end` row).** MA's idle reasons are *not* all ACP turn-ends — a Form-C adapter maps them as: `end_turn` → ACP `end_turn` (real turn end); **`requires_action` → NOT a stopReason** — it's the permission/custom-tool *pause*, so the adapter issues `session/request_permission` (or the custom-tool round-trip) and the ACP prompt **stays open** (the turn resumes on `user.tool_confirmation`); `retries_exhausted` → ACP `max_turn_requests` (or `internalError` if surfaced as a hard error). So MA's `requires_action` lands on the *permission* row, and only `end_turn`/`retries_exhausted` are genuine ACP turn-terminators.

**MA `stop_reason` → ACP 映射（解决 `turn end` 那一行）。** MA 的 idle 原因*并非*全都是 ACP 的 turn 结束——一个 Form-C adapter 这样映射它们：`end_turn` → ACP `end_turn`（真正的 turn 结束）；**`requires_action` → 不是 stopReason**——它是权限/自定义工具的*暂停*，所以 adapter 发出 `session/request_permission`（或自定义工具往返）而 ACP prompt **保持打开**（turn 在 `user.tool_confirmation` 时恢复）；`retries_exhausted` → ACP `max_turn_requests`（若作为硬错误暴露则为 `internalError`）。因此 MA 的 `requires_action` 落在*权限*那一行，只有 `end_turn`/`retries_exhausted` 才是真正的 ACP turn 终结符。

(Pinning MA's `stop_reason` to the object `{type:"end_turn"}` — *not* the bare string the binary emits — was a real fidelity point in the `claude-remote-3rd/managed-agents-api` backend; it lands exactly on ACP's `end_turn`.)

（把 MA 的 `stop_reason` 钉到对象 `{type:"end_turn"}`——*而非*二进制发出的裸字符串——在 `claude-remote-3rd/managed-agents-api` 后端里是一个真实的保真度要点；它恰好落在 ACP 的 `end_turn` 上。）

## What's genuinely different (not just transport) / 真正不同之处（不只是传输层）

1. **Who hosts the agent.** ACP-local: the editor spawns the agent as a subprocess on your machine. MA: **Anthropic hosts** the loop + a per-session sandbox container; the client never runs the agent.
2. **Cloud-infra primitives MA has and ACP doesn't.** `environment` (swappable sandbox — incl. `self_hosted`: *your* worker long-polls the work queue), `vault` (managed credentials), `memory_store` (cross-session memory), `deployment` (cron-scheduled sessions). ACP is "one conversation wire"; MA is "hosted agent as a service."
3. **Open vs proprietary / stability.** ACP is public `protocol/v1`, cross-vendor. MA is beta, Anthropic-only, version-drifting (same caveat as stream-json).

1. **谁托管 agent。** ACP-local：编辑器在你的机器上把 agent 作为子进程 spawn 起来。MA：**Anthropic 托管** loop + 一个 per-session 的沙箱容器；client 从不运行 agent。
2. **MA 有而 ACP 没有的云基础设施原语。** `environment`（可切换的沙箱——含 `self_hosted`：*你的* worker 长轮询工作队列）、`vault`（托管凭据）、`memory_store`（跨会话记忆）、`deployment`（cron 排程的会话）。ACP 是「一条对话 wire」；MA 是「托管 agent 即服务」。
3. **开放 vs 专有 / 稳定性。** ACP 是公开的 `protocol/v1`，跨厂商。MA 是 beta、仅 Anthropic、版本漂移（与 stream-json 同样的注意事项）。

## Why this matters for `claude-acp` — a third backend, and the full local stack / 为何这对 `claude-acp` 重要——一条第三后端，以及完整的本地栈

This project's value prop is **fidelity + operator-grade enrichment** over the lossy official adapter (see [`overview-design.md`](overview-design.md), [`official-adapter-analysis.md`](official-adapter-analysis.md)). Managed Agents opens two new directions:

本项目的价值主张是在有损的官方 adapter 之上做**保真度 + 运维级增强**（见 [`overview-design.md`](overview-design.md)、[`official-adapter-analysis.md`](official-adapter-analysis.md)）。Managed Agents 打开了两个新方向：

### Form C — MA-backed ACP agent (hosted execution) / Form C——MA 支撑的 ACP agent（托管执行）

A `claude-acp` agent whose backend is a **Managed Agents session** instead of a local binary: ACP `session/prompt` → `sessions.events.send(user.message)`; MA SSE → ACP `session/update`; `requires_action`/`tool_confirmation` → `request_permission`; `interrupt` → `session/cancel`; `status_idle.stop_reason` → ACP `stopReason`. The concept map above *is* the adapter.

一个 `claude-acp` agent，其后端是一个 **Managed Agents session** 而非本地二进制：ACP `session/prompt` → `sessions.events.send(user.message)`；MA SSE → ACP `session/update`；`requires_action`/`tool_confirmation` → `request_permission`；`interrupt` → `session/cancel`；`status_idle.stop_reason` → ACP `stopReason`。上面那张概念对照表*就是*这个 adapter。

- **Gains** ACP can't otherwise reach locally: hosted sandbox isolation, `vault`/`memory_store`, cron `deployment`s, `self_hosted` environments — surface these to enhanced clients via `_meta`.
- **Fidelity is actually easier here than over the SDK**: MA already emits structured `span.model_request_end.model_usage` (cache tokens, per-model) and explicit `session.status_*` lifecycle as first-class events — much of the **dropped richness** the SDK abstracts (see [`official-adapter-analysis.md`](official-adapter-analysis.md), a re-derived list, not a fixed "12") is native on the MA wire. The enrichment job shifts from *recovering* dropped data to *mapping* rich data into ACP + `_meta`.
- **Cost:** remote, proprietary, beta, version-fragile; per-turn billing draws your org limits.

- **收益** 是 ACP 在本地否则够不到的：托管沙箱隔离、`vault`/`memory_store`、cron `deployment`、`self_hosted` 环境——经由 `_meta` 把这些呈现给增强版 client。
- **保真度在这里其实比经由 SDK 更容易**：MA 已经把结构化的 `span.model_request_end.model_usage`（cache token，per-model）和显式的 `session.status_*` 生命周期作为一等事件发出——SDK 抽象掉的**被丢弃的丰富性**（见 [`official-adapter-analysis.md`](official-adapter-analysis.md)，一个重新推导的清单，而非固定的「12」）大部分在 MA wire 上是原生的。增强的工作从*恢复*被丢弃的数据转变为把丰富数据*映射*进 ACP + `_meta`。
- **代价：** 远端、专有、beta、版本脆弱；按 turn 计费会消耗你的组织额度。

### The three-layer local stack (via `claude-remote-3rd/managed-agents-api`) / 三层本地栈（经由 `claude-remote-3rd/managed-agents-api`）

[`../../managed-agents-api/`](../../managed-agents-api/) is a local server that speaks the **MA wire** (`/v1/sessions` + SSE, validated against the official SDK) but **executes via local `claude` stream-json**. So Form C can run entirely offline-of-Anthropic-cloud:

[`../../managed-agents-api/`](../../managed-agents-api/) 是一个本地 server，它讲 **MA wire**（`/v1/sessions` + SSE，对照官方 SDK 验证过）但**经由本地 `claude` stream-json 执行**。因此 Form C 可以完全脱离 Anthropic 云运行：

```
Editor (ACP client)
   ⇅  ACP / JSON-RPC stdio                 ← portable, stable
claude-acp agent  (Form C: MA-backed)
   ⇅  /v1/sessions + SSE  (baseURL→local)  ← Managed Agents wire (this doc)
claude-remote-3rd/managed-agents-api backend
   ⇅  stream-json + control                ← proprietary, richest  (exp/cc-internals)
claude binary
```

This is the literal "three protocols stacked." It's useful as: a **test/mocking substrate** (drive an ACP agent against a deterministic local MA backend, no cloud cost), a **governance seam** at the MA altitude (sit between an MA client and execution — exactly what the `claude-remote-3rd/managed-agents-api` server is), or a path to **swap local↔cloud execution** behind one ACP face by repointing `baseURL`.

这就是字面意义上的「三层协议叠栈」。它可用作：一个**测试/mock 基底**（拿一个确定性的本地 MA 后端来驱动一个 ACP agent，零云成本），一个 MA 高度上的**治理接缝**（坐在一个 MA client 与执行之间——正是 `claude-remote-3rd/managed-agents-api` server 所是的），或一条通过重指 `baseURL` 就能在单一 ACP 门面之后**切换本地↔云执行**的路径。

## Three interception altitudes (extends `acp-relationship.md`'s two) / 三个拦截高度（扩展 `acp-relationship.md` 的两个）

`acp-relationship.md` framed two seams (ACP for portability, stream-json for Claude depth). MA adds a **third, middle seam**:

`acp-relationship.md` 勾勒了两个接缝（ACP 用于可移植性，stream-json 用于 Claude 深度）。MA 补上一个**第三、居中的接缝**：

- **ACP** — cross-vendor governance/portability (same seam for any ACP agent).
- **Managed Agents `/v1/sessions`** — Claude-hosted-fleet governance: session lifecycle, per-model usage/cost, custom-tool and permission (`requires_action`) gating, **without** the binary's version-fragility. The `claude-remote-3rd/managed-agents-api` server *is* an example of sitting on this seam.
- **stream-json** — deepest Claude-internal telemetry (38 `system` subtypes, `hook_callback`, tengu, `total_cost_usd`); most fragile.

- **ACP** —— 跨厂商的治理/可移植性（对任何 ACP agent 都是同一个接缝）。
- **Managed Agents `/v1/sessions`** —— Claude 托管机队的治理：session 生命周期、per-model 用量/成本、自定义工具与权限（`requires_action`）门控，**没有**二进制的版本脆弱性。`claude-remote-3rd/managed-agents-api` server *就是*坐在这个接缝上的一个例子。
- **stream-json** —— 最深的 Claude 内部遥测（38 种 `system` 子类型、`hook_callback`、tengu、`total_cost_usd`）；最脆弱。

Rule of thumb: **portable/cross-vendor → ACP; hosted-fleet + structured cost/lifecycle → Managed Agents; last-mile Claude-internal depth → stream-json.** Permission-gating is doable at all three.

经验法则：**可移植/跨厂商 → ACP；托管机队 + 结构化成本/生命周期 → Managed Agents；最后一公里的 Claude 内部深度 → stream-json。** 权限门控在三者上都可做。

## Cross-references / 交叉引用

- [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md) — ACP ↔ stream-json (the local-binary edge; concept map + stacking).
- [`../../managed-agents-api/`](../../managed-agents-api/) — working local MA backend (official-SDK validated) + [`reverse-engineering/managed-agents-third-party-server.md`](../../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md) (the four third-party-server roles; MA endpoints/events/auth).
- [`overview-design.md`](overview-design.md) — the Form A / Form B / hybrid framing this extends with Form C.
- MA wire source of truth: `refs/claude-code-2.1.175/managed-agents-docs/MA-*.md` (local-only).

- [`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md) —— ACP ↔ stream-json（本地二进制那条边；概念对照 + 叠栈）。
- [`../../managed-agents-api/`](../../managed-agents-api/) —— 可用的本地 MA 后端（官方 SDK 验证过）+ [`reverse-engineering/managed-agents-third-party-server.md`](../../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md)（四种第三方 server 角色；MA 端点/事件/认证）。
- [`overview-design.md`](overview-design.md) —— 本文用 Form C 扩展的 Form A / Form B / 混合式框架。
- MA wire 权威来源：`refs/claude-code-2.1.175/managed-agents-docs/MA-*.md`（仅本地）。

> Both moving targets: ACP is `protocol/v1`; the MA wire is beta and version-drifting. Re-verify against the official SDK / live API before depending on exact fields.
>
> 两者都是移动靶：ACP 是 `protocol/v1`；MA wire 是 beta 且版本漂移。在依赖具体字段之前，对照官方 SDK / 实时 API 重新验证。
