# 设计归档（时点快照）

> ⚠️ **这些是逐特性的时点设计/计划文档，按当时状态写就，可能含已被取代的命名与方案**（例如旧的 jsonl 存储、`neighbors_*` 工具名、`mcp__plugin_neighbors_neighbors__*` id）。它们仅供**溯源**——理解某个决策"当时为什么这么定"。
>
> **当前实现以 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) 为准**；二者冲突时信 ARCHITECTURE。

## 内容

- [`00-origin-想法.md`](00-origin-想法.md) —— 最初的需求与原则（含早期 jsonl/`@apple` 设想，后被 file-per-message 取代）。
- [`specs/`](specs/) —— 各特性的设计规范（已评审修订）。
- [`plans/`](plans/) —— 对应的实现计划（TDD 步骤）。

按时间/特性：初始插件（`2026-06-12-neighbors-*`）→ 命令与协作 skill、惰性创建、死会话 GC、userConfig、跨 worktree 作用域（`2026-06-13-*`）。后续增强（状态新鲜度、线程化、限频、注册表韧性等）未单独建档，直接见 [CHANGELOG](../../CHANGELOG.md) 与 ARCHITECTURE。
