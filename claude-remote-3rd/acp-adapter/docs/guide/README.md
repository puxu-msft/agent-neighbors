# claude-acp — Usage Guide / 用法指南

A categorized guide to running and operating the enhanced ACP agent/server for Claude. The
[`README`](../../README.md) is the overview + quickstart; this guide is the depth. Authoritative
design lives in the per-feature docs under [`../`](../) (linked from each page).

本指南按类别介绍如何运行与运维「面向 Claude 的增强型 ACP 智能体/服务器」。[`README`](../../README.md) 是概览 + 快速上手,本指南是细节;各特性的权威设计见 [`../`](../)(每页都有链接)。

**This guide is authoritative for usage/how-to; the design/spec/plan docs under [`../`](../) are the decision-record — they point back here for usage.** / 本指南是用法/操作的权威源;`../` 下的设计/spec/plan 文档是决策记录,它们的用法说明反过来指向本指南。

## Reading order / 阅读顺序

Start with **Getting started**, then jump to whichever deployment shape and features you need. The
**Configuration reference** is the flat index of every `CLAUDE_ACP_*` knob.

从 **Getting started** 开始,再按需跳到对应的部署形态与特性。**Configuration reference** 是所有
`CLAUDE_ACP_*` 开关的扁平索引。

## Pages / 页面

### Understand it / 理解
- [Architecture](architecture.md) — how it works: transport-agnostic engine, two front-ends, the pluggable driver, the deterministic mapping core, the middleware pipeline, cross-cutting concerns — mapped to `src/` / 它如何运作:传输无关的引擎、两个前端、可插拔 driver、确定性映射核心、中间件流水线、横切关注点——对照到 `src/`

### Run it / 运行
- [Getting started](getting-started.md) — install, run the stdio agent, wire an editor, first turn / 安装、跑 stdio 智能体、接编辑器、第一轮
- [Agent mode (stdio)](agent-mode.md) — the default local ACP agent an editor spawns / 编辑器派生的默认本地 ACP 智能体
- [Server mode (WS/HTTP)](server-mode.md) — listening multi-connection agent: auth, session pool, reconnect / 监听式多连接:鉴权、会话池、重连

### Choose a backend / 选后端
- [Backends](backends.md) — Local-SDK (default, →`claude` binary) vs Managed-Agents cloud (Form C) / 本地 SDK vs 托管 Agents 云

### What it can do / 能力
- [Capabilities](capabilities.md) — rich usage/cost, event/tool fidelity, steering · setModel · forced interrupt, rewind/fork-by-message, `_meta.claudeCode` extras + neutral-client compatibility / 富用量成本、事件与工具保真、引导·切模型·强制中断、按消息回退/分叉、`_meta` 扩展与中立客户端兼容
- [Permissions & tools](permissions-and-tools.md) — the permission round-trip, curated `editor_*` fs tools + client-tool registry, deliberate non-passthrough of raw `mcpServers` (ADR-022), the `onPermissionRequest` governance seam / 权限往返、精选的 `editor_*` fs 工具与客户端工具注册表、刻意不透传裸 `mcpServers`(ADR-022)、`onPermissionRequest` 治理接缝
- [Web search](web-search.md) — the built-in `web_search` tool (no Anthropic-billed server tool) / 内置联网搜索(不开通 Anthropic 计费的服务器工具)
- [Below-SDK tap (Form-B shim)](below-sdk-tap.md) — capture the raw stream-json underneath the SDK, two wirings / 抓取 SDK 之下的原始 stream-json,两种接线
- [_meta schema reference](meta-schema.md) — the full `_meta.claudeCode` enrichment schema (versioned by `enhanced.version`) / 完整 `_meta.claudeCode` 增强 schema

### Operate it / 运维
- [Telemetry](telemetry.md) — content-free per-turn records → OTEL/HTTP sink / 内容无关的逐轮记录 → OTEL/HTTP sink
- [Security & operations](security-and-operations.md) — security posture, session isolation, operator-locked config, production checklist / 安全态势、会话隔离、operator-locked 配置、生产清单
- [Troubleshooting](troubleshooting.md) — symptom → cause → fix for the real startup/runtime failures (fail-closed errors, drift warning, billed-scenario SKIP) / 真实启动/运行失败的「症状 → 原因 → 修复」（fail-closed 错误、漂移警告、billed 场景 SKIP）
- [Configuration reference](configuration.md) — every `CLAUDE_ACP_*` var by family: default, meaning, scope / 所有 `CLAUDE_ACP_*` 变量按家族:默认、含义、作用域

### Coming from the stock adapter / 从官方适配器过来
- [Migrating from the official adapter](migrating-from-official.md) — drop-in over the same ACP contract, what it recovers, parity deltas / 同一 ACP 契约上即插即用、恢复了什么、parity 差异

## Conventions / 约定

- **Runs on Bun.** Examples assume a logged-in `claude` on `PATH` and this package built (`bun install`). / **跑在 Bun 上**;示例假设 `claude` 已登录在 `PATH`、本包已 `bun install`。
- **Config scope**: each `CLAUDE_ACP_*` var is tagged **operator-locked** (policy/security/audit — never client-overridable) or **client-overridable** (model/effort) — see [Configuration reference](configuration.md). / 每个变量标注 **operator-locked** 或 **client-overridable**。
- **Default-off, zero-cost**: every enhancement (server, web-search, shim, telemetry) is opt-in via env; unset = stock behavior. / 一切增强均经环境变量选择启用,不设 = 原生行为。
