# Roadmap — codex-subagent / 路线图 —— codex-subagent

Direction for the `codex-subagent` plugin (codex-broker's 4th face, packaged for the marketplace). **Source of truth is [`claude-remote-3rd/codex-broker`](../../../claude-remote-3rd/codex-broker/)** — any behavior change lands there, then `bun scripts/sync-core.mjs` re-vendors and the drift-guard in `test-selfcheck.mjs` enforces vendored ≡ source. Design rationale: [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md).

`codex-subagent` 插件（codex-broker 第四张面、打包上架）的方向。**源在 [`claude-remote-3rd/codex-broker`](../../../claude-remote-3rd/codex-broker/)**——改行为落在那里、`bun scripts/sync-core.mjs` 再生成，`test-selfcheck.mjs` 的 drift-guard 断言 vendored ≡ source。设计见 [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md)。

## 现状 / Status

**§5 driver-face + 工具两层化均已完整交付。** 三张委派面(交互式直驱 / `codex-driver` 子代理 / `spawn`+`await`)、身份感知 `ll_start`、可靠主通道 push(带正文 + per-agentMessage 触发 + 三类帧)、durable label→thread registry、gate-yield(绝不 auto-decline)、优雅回收(reapMode + reap-persist)、无孤儿拆除与看门狗、以及工具面两层化重构(11 个工具:9 个低层 `ll_*` 原语(全参数面)+ 2 个高层裸名 `spawn`/`await`(精简);历史沿革:平级 `codex_*` → 两层 `ll_*`/`spawn`/`await`)——均已 shipped + 多轮对抗复审 + billed 真机验收。交付明细见 [../CHANGELOG.md](../CHANGELOG.md),当前架构见 [ARCHITECTURE.md](ARCHITECTURE.md)。

The §5 driver-face and the two-layer tool surface refactor are both fully delivered: three delegation faces (inline direct-drive / `codex-driver` subagent / `spawn`+`await`), identity-aware `ll_start`, a reliable-primary-channel push, durable label→thread registry, gate-yield (never auto-decline), graceful reap (reapMode + reap-persist), orphan-free teardown + watchdogs, and the two-layer tool surface (11 tools: 9 low-level `ll_*` primitives + 2 high-level bare `spawn`/`await`; history: flat `codex_*` → two-layer `ll_*`/`spawn`/`await`) — all shipped, multi-round adversarially reviewed, and billed-live-verified.

## 候选未来方向 / Candidate directions

延后但保留设计上下文的候选大特性(delayed messaging 通道 ②③、容器化 sandbox、Windows 支持)、已裁定不做的边界、以及 standing follow-ups,**均记于 [BACKLOG.md](BACKLOG.md)**。

Deferred candidate features (messaging channels ②③, container sandbox, Windows), out-of-scope boundaries, and standing follow-ups all live in [BACKLOG.md](BACKLOG.md).
