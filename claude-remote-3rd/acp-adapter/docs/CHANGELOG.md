# Changelog — claude-acp / 变更日志

The dated delivery timeline for the enhanced ACP adapter. This file carries the **history** (which milestone / phase landed when, with commit anchors); the [`README`](../README.md) describes the **current state** in present tense, [`ROADMAP.md`](ROADMAP.md) tracks the **milestone status**, and [`plan.md`](plan.md) is the **per-stage implementation plan**. For finer granularity, `git log -- acp-adapter/` and the per-feature design docs (linked below) are authoritative.

本文件是增强型 ACP 适配器带日期的交付时间线，承接**历史**（哪个里程碑/阶段何时落地，附 commit 锚点）；[`README`](../README.md) 用现在时描述**当前状态**，[`ROADMAP.md`](ROADMAP.md) 追踪**里程碑状态**，[`plan.md`](plan.md) 是 **per-stage 实现计划**。更细的粒度以 `git log -- acp-adapter/` 与各特性设计文档（下文链接）为准。

Dates are commit dates (`%cs`). Where a milestone predates the `acp-adapter/` directory rename (2026-06-27) and carries no precise commit anchor, it is dated to its month and cross-referenced to its design doc rather than invented.

日期取 commit 日期（`%cs`）。若某里程碑早于 `acp-adapter/` 目录改名（2026-06-27）且无精确 commit 锚点，则只标注到月份并交叉引用其设计文档，而不臆造日期。

---

## 2026-07-08 — Form-B `CLAUDE_CODE_EXECUTABLE` stream-json shim (Stage 6) / Form-B stream-json shim

A below-SDK tap that sits on the stream-json wire *between* the claude-agent-SDK and the real `claude`, observing every frame (control-plane handshake, `system:init`, tool IO, assistant deltas) the ACP/SDK layer never surfaces — for capture, audit, and (later, via enforce-ready seams) governance. Byte-exact passthrough is decoupled from decode (the wire is forwarded verbatim before any decode work; a decode/capture fault is caught + counted, never reaching the wire). Two wirings share one tap. Design: [`form-b-shim-design.md`](form-b-shim-design.md) (with as-built banner); plan: [`form-b-shim-plan.md`](form-b-shim-plan.md).

一个 below-SDK 抓取，坐在 claude-agent-SDK 与真实 `claude` 之间的 stream-json 线上，观察 ACP/SDK 层从不露面的每一帧（控制面握手、`system:init`、工具 IO、助手增量）——用于抓取、审计，以及（其后经 enforce-ready 接缝的）治理。字节级透传与解码解耦（线上字节在任何解码之前原样转发；解码/抓取故障被捕获并计数，绝不触及线上）。两种接线共用一套抓取。设计见 [`form-b-shim-design.md`](form-b-shim-design.md)（带 as-built banner）；计划见 [`form-b-shim-plan.md`](form-b-shim-plan.md)。

- **Two wirings:** hybrid in-process tap (`CLAUDE_ACP_SHIM=on` installs it as the SDK's `spawnClaudeCodeProcess` seam — no extra process) + standalone bin (`bin/claude-acp-shim` via `CLAUDE_CODE_EXECUTABLE`, out-of-process). `off` (default) = byte-identical to today, zero cost.
- **Security:** content capture default-OFF (metadata-only until the exact `CLAUDE_ACP_SHIM_CAPTURE=frames` token + a loud warning); JSONL files `0600` unconditionally, `O_NOFOLLOW` + symlink/hardlink/group-writable refusal, bounded drop-oldest rotation ring; operator-locked config (client-options strip present as a forward contract); diagnostics never carry frame `raw`.
- commits: pure core `f3017c8`..`7555cde` · sinks `dac49f8`..`cc46bb4` · fake-claude `58af9b4` · tap+bin `85643db` `9e6448f` `3ffc53b` · Phase-0 teardown probe `e6f298f` · hybrid `be65dc0` `054cb28` · real-claude E2E gate `4f298dc`.

## 2026-07-08 — Built-in web search / 内置联网搜索

An in-process `web_search` tool (and an `external` MCP-passthrough mode), so the model gets real web search WITHOUT provisioning Anthropic's first-party (Anthropic-billed) server tool. Works in both `agent`/stdio and `server` modes; `off` by default. Results delivered as markdown text. Design: [`web-search-tool-design.md`](web-search-tool-design.md).

一个进程内 `web_search` 工具（外加 `external` MCP 透传模式），让模型获得真正的联网搜索能力，而**不**开通 Anthropic 第一方（Anthropic 计费）服务器工具。在 `agent`/stdio 与 `server` 两种模式下都可用；默认 `off`。结果以 markdown 文本交付。设计见 [`web-search-tool-design.md`](web-search-tool-design.md)。

- providers `duckduckgo` (keyless) / `tavily` / `brave`; env-gated with fail-closed validation; per-search AbortController timeout.
- commits: `1681e10` (dep) · `cce5a99` (providers) · `76b1eee` (tool+timeout) · `3bda69c` (config) · `8eca734` (wiring, both modes) · `87ab43c` (real-claude gate + docs) · `f007dc3` (review folds).

## 2026-07-07 — v2 surfaces + enrichment gap closures / v2 面 + 增强缺口闭合

The bulk of the v2 work landed on `main` this day: server mode, governance telemetry, steering/setModel, and two enrichment gap closures — all built on the long-lived per-session `query()` rewrite (below).

v2 的主体在这一天落地 `main`：服务器模式、治理遥测、引导/切模型，以及两个增强缺口闭合——全部构建在按会话长驻 `query()` 重写（见下）之上。

**Server mode (Stage 7).** A long-lived multi-connection listener serving the same engine over stdio / ws / http at transport parity; bearer auth + per-session isolation + a cross-connection session registry. Design: [`ws-http-server-design.md`](ws-http-server-design.md); as-built: [`ws-http-server-plan.md`](ws-http-server-plan.md) §7 (Phases 1–4).

**服务器模式（Stage 7）。** 一个长驻的多连接监听器，把同一套引擎经 stdio/ws/http 以线上语义一致对外服务；bearer 鉴权 + 按会话隔离 + 跨连接会话注册表。设计见 [`ws-http-server-design.md`](ws-http-server-design.md)；as-built 见 [`ws-http-server-plan.md`](ws-http-server-plan.md) §7（Phases 1–4）。

**Steering + setModel + forced interrupt (Phase E).** An in-flight 2nd `session/prompt` is pushed onto the live input (steer-vs-FIFO decided by `claude`); `setModel` via `session/set_config_option`; forced interrupt-and-redirect via `_meta.claudeCode.interrupt`. As-built: [`steering-setmodel-as-built.md`](steering-setmodel-as-built.md).

**引导 + 切模型 + 强制中断（Phase E）。** 进行中途的第二个 `session/prompt` 被推入实时输入（引导还是 FIFO 由 `claude` 决定）；`setModel` 经 `session/set_config_option`；强制中断并改向经 `_meta.claudeCode.interrupt`。as-built 见 [`steering-setmodel-as-built.md`](steering-setmodel-as-built.md)。

- Phase E tasks T1–T8: `f8335eb` `b9a0212` `eab5591` `d1d338b` `34f39b4` `7c4463d` `647ea2f` `8c6c441`; closeout `683e7a8`.

**Governance slice 1 — middleware pipeline + telemetry sink.** An async capability-tiered pipeline with a content-free per-turn telemetry stage over an OTEL/HTTP sink (operator-locked, fail-open, flush-on-shutdown). Design: [`governance-pipeline-telemetry-design.md`](governance-pipeline-telemetry-design.md).

**治理切片 1——中间件流水线 + 遥测汇聚。** 一条按能力分级的异步流水线，含一个无内容的按轮次遥测阶段，经 OTEL/HTTP 汇聚（operator 锁定、fail-open、关停时 flush）。设计见 [`governance-pipeline-telemetry-design.md`](governance-pipeline-telemetry-design.md)。

- pipeline/telemetry: `ba642f7` (P3) · `5e14c42` (OTEL deps) · `4aff219` (P4.2) · `e006e3f` (P4.3) · `7e62674` (P4.4) · `80ca5cc` (P4.5) · `d126629` (P4 review: bare default boots telemetry-free) · `ec69252` (as-built docs).

**Stage 3.2 enrichment gap closures.** `is_error` fencing (error tool-result text in plain ``` fences, real-wire verified against claude 2.1.186) and web-search → native `resource_link`.

**Stage 3.2 增强缺口闭合。** `is_error` 围栏（错误工具结果文本用纯 ``` 围栏包裹，对真实 claude 2.1.186 做过线上验证）与 联网搜索 → 原生 `resource_link`。

- commit: `e9299a2`.

## 2026-06-30 — Form C: Managed-Agents execution backend / 执行后端

The same agent can execute through a self-hosted Managed Agents `/v1/sessions` backend instead of the local Agent SDK, via a `Driver` seam. Tool permissions and the editor's fs capability work over the backend; `fork` and full `loadSession` replay are not supported there, and raw `mcpServers` are intentionally not consumed. ADR-021/022; design: [`managed-agents-and-acp.md`](managed-agents-and-acp.md).

同一个智能体可经一个自托管的 Managed Agents `/v1/sessions` 后端（而非本地 Agent SDK）执行，走一个 `Driver` 接缝。工具权限与编辑器 fs 能力在该后端上可用；该后端不支持 `fork` 和完整 `loadSession` 回放，且原始 `mcpServers` 被有意不消费。见 ADR-021/022；设计见 [`managed-agents-and-acp.md`](managed-agents-and-acp.md)。

- `5bc71bb` (B0 driver seam) · `67cdde0` (ManagedAgentsDriver) · `ef4aa73` (client-tool subsystem) · `2915861` (Form C closeout) · `38a45e4` (ADR-021/022) · `034fc9d` (README).

## 2026-06-26 → 07-07 — Long-lived per-session query / 按会话长驻 query

The local backend moved from a per-turn `query()` to ONE long-lived `query()` per session drained by a streaming consumer (prompts push onto a `Pushable`, await their turn's settle; cancel via interrupt + a 30s backstop; in-place rewind via quiesce+recreation). This is the v2 server-mode foundation. Managed-Agents keeps its per-turn model behind the `ExecutionBackend` seam. Design: [`long-lived-query-plan.md`](long-lived-query-plan.md); Phase C cutover: [`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md).

本地后端从按轮 `query()` 改为每会话一个长驻 `query()`，由流式消费者抽取（prompt 推入 `Pushable`、等待各自轮次结算；取消经 interrupt + 30 秒兜底；原地 rewind 经 quiesce+重建）。这是 v2 服务器模式的地基。Managed-Agents 把它的按轮模型留在 `ExecutionBackend` 接缝之后。设计见 [`long-lived-query-plan.md`](long-lived-query-plan.md)；Phase C 切换见 [`long-lived-query-phase-c-cutover.md`](long-lived-query-phase-c-cutover.md)。

- Phase A `2810205` (2026-06-26) · Phase B `f96b6f4` (2026-06-30) + `bbb5e92` (2026-07-07) · Phase C cutover `dcb2912` (2026-07-07).

## 2026-06-26 — v1.1 gap-8: rewind / fork-by-message / 按消息 rewind/fork

An ACP client can `session/fork` (whole-session) or fork at a chosen message via `_meta.claudeCode.rewind.{messageId}`, plus `session/load` history replay, `session/resume`, and in-place rewind (`resumeSessionAt` conversation truncation). The ACP session id is unified with the SDK session id for cross-process reconnect. File-state rewind is deferred. Reference: [`gap-8-rewind-fork.md`](gap-8-rewind-fork.md).

ACP 客户端可 `session/fork`（整会话）或经 `_meta.claudeCode.rewind.{messageId}` 在选定消息处 fork，外加 `session/load` 历史回放、`session/resume` 与原地 rewind（`resumeSessionAt` 对话截断）。ACP 会话 id 与 SDK 会话 id 统一以支持跨进程重连。文件状态 rewind 推迟。参考 [`gap-8-rewind-fork.md`](gap-8-rewind-fork.md)。

- commits: `c2d704d` (fork-to-new core) · `b33e890` (persistent messageIdToUuid map) · `9dcfd70` (loadSession + history replay) · `8c971e9` (in-place rewind).

## 2026-06 — v1: the faithful adapter / v1 忠实适配器

The initial milestone (Stages 0–3 + 8; roadmap in [`ROADMAP.md`](ROADMAP.md), per-stage plan in [`plan.md`](plan.md)). A forked, deterministic SDK-message→ACP reducer that reproduces the stock adapter's ACP behavior on the golden fixtures, plus the Claude-specific enrichment the stock adapter drops, all under `_meta` so neutral clients stay compatible. Shipped with a typed reference client helper and `bunx` packaging.

首个里程碑（Stages 0–3 + 8；里程碑见 [`ROADMAP.md`](ROADMAP.md)，per-stage 计划见 [`plan.md`](plan.md)）。一个 fork 出来的、确定性的 SDK-message→ACP reducer，在 golden fixtures 上复现官方适配器的 ACP 行为，外加官方丢弃的 Claude 专有增强信息，全部置于 `_meta` 之下以保持中立客户端兼容。随附一个带类型的参考客户端辅助库与 `bunx` 打包。

- **Stage 0** — scaffold + test harness.
- **Stage 1** — fork the mapping core + baseline parity.
- **Stage 2** — rich usage/cost via `_meta.claudeCode.usage` + reference helper.
- **Stage 3** — dropped `system` subtypes (Tier-4 gated chat line + `_meta.claudeCode.event`; Tier-3 neutral-invisible `_claude/event` notification), `mirror_error` → data-loss warning, `Bash rm/mv` → `delete`/`move` ToolKinds.
- **Stage 3.1 / 3.2** — structured content: per-tool `tool_use_result` passed through under `_meta.claudeCode.content`, with the flattened text kept as the neutral `content[]`/`rawOutput` floor (`rawOutput` passes the raw `tool_result.content` through — stock-faithful); native ACP ContentBlocks (Read image → native `image`; WebFetch → native `resource`; Bash → ```console fencing). Reference: [`stage-3.2-structured-content.md`](stage-3.2-structured-content.md).
- **v1.1 gap-5** — subagent transparency: a Task subagent's inner tool calls tagged `_meta.claudeCode.subagent`; completion as a `task_notification` event; prose under the Task result's `_meta.claudeCode.content`.
- **Stage 8 (v1 close)** — neutral-client compat proof, published reference helper, `claude` build-version drift guard, LICENSE/NOTICE (Apache-2.0 fork), `bunx` packaging. `enhanced.version` bump policy resolved 2026-06-25.
