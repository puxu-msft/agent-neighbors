# Roadmap — codex-subagent / 路线图 —— codex-subagent

Direction for the `codex-subagent` plugin (codex-broker's 4th face, packaged for the marketplace). **Source of truth is [`claude-remote-3rd/codex-broker`](../../../claude-remote-3rd/codex-broker/)** — any behavior change lands there, then `bun scripts/sync-core.mjs` re-vendors and the drift-guard in `test-selfcheck.mjs` enforces vendored ≡ source. Design rationale: [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md).

`codex-subagent` 插件（codex-broker 第四张面、打包上架）的方向。**源在 [`claude-remote-3rd/codex-broker`](../../../claude-remote-3rd/codex-broker/)**——改行为落在那里、`bun scripts/sync-core.mjs` 再生成，`test-selfcheck.mjs` 的 drift-guard 断言 vendored ≡ source。设计见 [ADR-034](../../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md)。

## 现状 / Status

**§5 driver-face 已完整交付、核心面稳定。** 三张委派面(交互式直驱 / `codex-driver` 子代理 / `codex_spawn`+`codex_await`)、身份感知 `codex_start`、可靠主通道 push(带正文 + per-agentMessage 触发 + 三类帧)、durable label→thread registry、gate-yield(绝不 auto-decline)、优雅回收(reapMode + reap-persist)、无孤儿拆除与看门狗——均已 shipped + 多轮对抗复审 + billed 真机验收。**当前无已承诺的下一里程碑;** codex_spawn 异步对等的 3 条真机 billed follow-up 见 [BACKLOG §C](BACKLOG.md)。交付明细见 [../CHANGELOG.md](../CHANGELOG.md),当前架构见 [ARCHITECTURE.md](ARCHITECTURE.md)。

The §5 driver-face is fully delivered and the core surface is stable — `codex_delegate` is now the async `codex_spawn` + `codex_await` pair, with gate-yield (never auto-decline) and graceful reclaim (reapMode + reap-persist). There is no committed next milestone at this time — see [../CHANGELOG.md](../CHANGELOG.md) for delivered work and [ARCHITECTURE.md](ARCHITECTURE.md) for the current architecture.

## 候选未来方向 / Candidate directions

延后但保留设计上下文的候选大特性(delayed messaging 通道 ②③、容器化 sandbox、Windows 支持)、已裁定不做的边界、以及 standing follow-ups,**均记于 [BACKLOG.md](BACKLOG.md)**。

Deferred candidate features (messaging channels ②③, container sandbox, Windows), out-of-scope boundaries, and standing follow-ups all live in [BACKLOG.md](BACKLOG.md).
