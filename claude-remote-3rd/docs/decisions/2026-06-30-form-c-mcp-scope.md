# Decision record — `claude-remote-3rd` Form C (MA-backed ACP adapter) + MCP scope
# 决策记录 —— `claude-remote-3rd` Form C(MA 后端 ACP adapter)+ MCP 范围

**Date:** 2026-06-30 · **Status:** Accepted · **Builds on:** the four-role taxonomy ([`../roles.md`](../roles.md)) and the Form C analysis ([`../../acp-adapter/docs/managed-agents-and-acp.md`](../../acp-adapter/docs/managed-agents-and-acp.md)). · **Convention:** bilingual, English paragraph first.

This record captures the decisions behind Form C — making the ACP adapter ([`acp-adapter/`](../../acp-adapter/)) able to drive [`managed-agents-api/`](../../managed-agents-api/) as an execution backend — and the scope boundary the user set on MCP. Each ADR traces to shipped, reviewed commits (`d915274…a59cd0e`).

本记录沉淀 Form C 的决策——让 ACP adapter 能以 `managed-agents-api/` 作执行后端——以及用户对 MCP 设定的范围边界。每条 ADR 都对应已交付、已复审的提交(`d915274…a59cd0e`)。

---

### ADR-021 — Form C: the ACP adapter drives managed-agents-api as a backend; the permission/custom-tool control plane is built INTO the local MA backend (un-descoping the PoC)
### ADR-021 —— Form C:ACP adapter 以 managed-agents-api 为后端;权限/自定义工具控制平面**补建**进本地 MA 后端(撤销 PoC 的 descope)

**Statement.** A pluggable `Driver` seam in the ACP adapter hosts a `LocalSdkDriver` (the existing local Agent SDK path, behaviour-unchanged) and a `ManagedAgentsDriver` (drives a `/v1/sessions` session over HTTP+SSE), selected by `CLAUDE_ACP_BACKEND`. Making this real required building the permission + custom-tool control plane that `managed-agents-api` had **explicitly descoped in its PoC** ([`2026-06-24-ma-local-backend-design.md`](../../managed-agents-api/docs/2026-06-24-ma-local-backend-design.md) §2): the cloud-driver now bridges the raw `claude` `can_use_tool` control wire to MA `requires_action`/`user.tool_confirmation`, and client-implemented tools to `mcp_set_servers`→`agent.custom_tool_use`/`user.custom_tool_result`. The local-callback vs MA-async-`requires_action` signature mismatch (the reason the Driver was deferred) is reconciled by a shared `ResolvePermission` (the existing `createCanUseTool`, reused — no duplicated permission mapping; fail-closed when an input rewrite can't ride MA's `user.tool_confirmation`). Both wires are billed-proven against real `claude` (`scenarios/*-wire-gate.mjs`); the full 3-deep stack (editor → ACP → adapter → managed-agents-api → real claude) is live-proven (`acp-adapter/scenarios/ma-e2e.mjs --live`).

**主张。** ACP adapter 里一个可插拔 `Driver` 接缝容纳 `LocalSdkDriver`(原本地 Agent SDK 路径、行为不变)与 `ManagedAgentsDriver`(经 HTTP+SSE 驱动 `/v1/sessions` 会话),由 `CLAUDE_ACP_BACKEND` 选择。要落地这点,必须补建 `managed-agents-api` 在 PoC 阶段**明确 descope**(见设计文档 §2)的权限+自定义工具控制平面:cloud-driver 现把原始 claude `can_use_tool` control 线桥成 MA `requires_action`/`user.tool_confirmation`,客户端工具桥成 `mcp_set_servers`→`agent.custom_tool_use`/`user.custom_tool_result`。本地回调 vs MA 异步 `requires_action` 的签名差异(当初推迟 Driver 的理由)经共享 `ResolvePermission`(复用既有 `createCanUseTool`、不复制映射;over MA 改写输入即 fail-closed)调和。两条线均对真 `claude` 计费实证;三层栈端到端 live 实证。

**Why.** The Form C analysis was complete on paper but unimplemented, and the gap it relied on (the MA backend's control plane) was a documented PoC scope cut that no integration test had ever exercised — precisely because Form C itself was deferred. Building Form C forced the cross-seam integration that closes that gap. **Realized in:** commits `d915274` (A0 gate) … `35f525f` (merged-review fixes).

**为何。** Form C 分析纸面完整但未实现,而它依赖的缺口(MA 后端控制平面)是一处记录在案的 PoC scope 切割、从无集成测试踩到——正因为 Form C 本身被推迟。把 Form C 做出来,强制了那条补缺的跨接缝集成。**落地于:** 提交 `d915274`(A0 gate)…`35f525f`(终审修复)。

### ADR-022 — Curated capability wrappers, NOT raw MCP-server passthrough to the agent — the MCP integration is intentionally NOT extended
### ADR-022 —— 给 agent 的是**精选的能力包装**,**不是**裸 MCP-server 透传 —— MCP 集成**刻意不扩展**

> **Partially superseded by [ADR-036](2026-07-06-ma-native-s3-config-mcp.md) (2026-07-06)** for the ma-api **agent-declared `mcp_servers`** surface: that raw surface IS now offered as a SEPARATE low-level MCP face (agent `mcp_servers` → claude's native `--mcp-config`), distinct from the high-level curated `acp-custom` server. The acp-adapter's ACP **`session/new.mcpServers` remains accepted-and-ignored** (ADR-022(a) for that surface + (b) entirely — no `@modelcontextprotocol/sdk` client — still stand). ADR-021 is unaffected.
>
> **对 ma-api 的 agent 声明的 `mcp_servers` 面被 [ADR-036](2026-07-06-ma-native-s3-config-mcp.md)（2026-07-06）部分取代：** 那张裸面现在作为一张**独立**的底层 MCP 面提供（agent `mcp_servers` → claude 原生 `--mcp-config`），与高层精选的 `acp-custom` server 分立。acp-adapter 的 ACP **`session/new.mcpServers` 仍 accepted-and-ignored**（ADR-022(a) 对那条缝 + (b) 整体——无 `@modelcontextprotocol/sdk` client——仍成立）。ADR-021 不受影响。

**Statement.** ACP carries a standard MCP-server declaration — `NewSessionRequest.mcpServers: Array<McpServer>` (stdio/http/sse/acp transports). We **decline to consume it**: the adapter neither (a) forwards `mcpServers` to the local `claude` worker's `--mcp-config`, nor (b) acts as an adapter-side MCP client that connects to those servers and bridges their `tools/list`/`tools/call` into the MA custom_tool channel. `mcpServers` from `session/new` is accepted-and-ignored (no error), and `@modelcontextprotocol/sdk` is **not** taken as a dependency. The **only** way client capabilities reach the agent is as **curated, named tool wrappers** — e.g. the standard ACP **fs capability** (`clientCapabilities.fs` + `fs/read_text_file`/`fs/write_text_file`) is surfaced as the deliberately-named `editor_read_file`/`editor_write_file` tools ([`acp-adapter/src/driver/acp-client-tools.ts`](../../acp-adapter/src/driver/acp-client-tools.ts)). That wrapper pattern stays; raw MCP passthrough does not.

**主张。** ACP 带一个标准 MCP-server 声明——`NewSessionRequest.mcpServers: Array<McpServer>`(stdio/http/sse/acp 四种传输)。我们**拒绝消费它**:adapter 既不(a)把 `mcpServers` 透传给本地 `claude` worker 的 `--mcp-config`,也不(b)充当 adapter 侧 MCP client 去连这些 server、把其 `tools/list`/`tools/call` 桥进 MA custom_tool 通道。`session/new` 的 `mcpServers` 被接受并忽略(不报错),`@modelcontextprotocol/sdk` **不**纳入依赖。客户端能力到达 agent 的**唯一**途径是**精选、具名的工具包装**——例如标准 ACP **fs 能力**(`clientCapabilities.fs` + `fs/read_text_file`/`fs/write_text_file`)被包装成刻意命名的 `editor_read_file`/`editor_write_file` 工具。这个包装模式保留;裸 MCP 透传不做。

**Why.** A raw MCP server is too low-level an interface to hand an AI agent directly: it dumps an arbitrary, unbounded set of tools + schemas onto the agent with no product curation — surface area the operator neither shaped nor scoped. A good agent tool surface is *curated* — named with intent, scoped to what the user means to expose, wrapped so the agent sees a clean affordance (the fs wrapper is the reference: one capability → two purpose-named tools, not "here is a filesystem MCP server, enumerate it"). Forwarding raw `mcpServers` trades that curation for an uncontrolled surface, which is the wrong product direction even though it is the more "standard" plumbing. ~~This is a deliberate scope ceiling, not a deferral.~~ — superseded for the ma-api surface by [ADR-036](2026-07-06-ma-native-s3-config-mcp.md) (raw passthrough IS offered on a separate low-level MCP server; the acp-adapter surface still declines). (User decision, 2026-06-30.)

**为何。** 裸 MCP server 作为直接喂给 AI agent 的接口过于底层:它把一组任意、无界的工具+schema 原样倾倒给 agent、毫无产品精选——一片运维者既没塑形也没限定的面。好的 agent 工具面是**精选的**——按意图命名、限定到用户想暴露的范围、包装成 agent 看到的干净可供性(fs 包装即范本:一个能力 → 两个目的明确的工具,而不是「这是个文件系统 MCP server、自己枚举去」)。透传裸 `mcpServers` 是拿这份精选去换一片不受控的面——即便那是更「标准」的接法,也是错误的产品方向。~~这是一道**刻意的范围上限**,不是推迟。~~ —— 对 ma-api 面已被 [ADR-036](2026-07-06-ma-native-s3-config-mcp.md) 取代（裸透传在一张独立的底层 MCP server 上提供；acp-adapter 面仍拒绝）。(用户决策,2026-06-30。)

**Consequences.** (1) `session/new.mcpServers` stays accepted-and-ignored; no MCP-client subsystem, no `@modelcontextprotocol/sdk` dependency. (2) The fs `editor_*` wrapper is the reference pattern for any future client capability we choose to surface (terminal, etc.) — each gets a curated wrapper, individually decided, never bulk passthrough. (3) The earlier "remaining seam: wire mcpServers" note in the Form C docs is reclassified from *deferred* to *intentionally not pursued (ADR-022)*.

**后果。** (1)`session/new.mcpServers` 保持接受并忽略;无 MCP-client 子系统、无 `@modelcontextprotocol/sdk` 依赖。(2)fs `editor_*` 包装是未来任何我们选择暴露的客户端能力(terminal 等)的范本——每个都做精选包装、逐个决策,绝不批量透传。(3)Form C 文档里早先「遗留缝:接 mcpServers」一条,从*推迟*重分类为*刻意不做(ADR-022)*。

---

## Scope boundary / 范围边界

Form C is the four-role taxonomy's Role-4 carried one layer up: the adapter is Role-4 over the ACP seam, the MA backend is Role-4 over the `/v1/sessions` seam, stacked. The inference/model channel remains the user's own, out of scope ([`../roles.md`](../roles.md) §scope boundary), unchanged. ADR-022 adds a product ceiling on top: capabilities reach the agent only through curated wrappers, never raw MCP-server enumeration.

Form C 是四角色 taxonomy 的 Role-4 上移一层:adapter 在 ACP 缝上是 Role-4、MA 后端在 `/v1/sessions` 缝上是 Role-4,叠起来。推理/模型渠道仍是用户自管、域外([`../roles.md`](../roles.md) §职责边界),不变。ADR-022 在其上再加一道产品上限:能力只经精选包装到达 agent,绝不裸 MCP-server 枚举。
