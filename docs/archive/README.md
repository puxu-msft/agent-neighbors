# 设计归档（时点快照）

> ⚠️ **这些是逐特性的时点设计/计划文档，按当时状态写就，可能含已被取代的命名与方案**（例如旧的 jsonl 存储、`neighbors_*` 工具名、`mcp__plugin_neighbors_neighbors__*` id）。它们仅供**溯源**——理解某个决策"当时为什么这么定"。
>
> **当前实现以 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) 为准**；二者冲突时信 ARCHITECTURE。

## 内容

- [`00-origin-想法.md`](00-origin-想法.md) —— 最初的需求与原则（含早期 jsonl/`@apple` 设想，后被 file-per-message 取代）。
- [`specs/`](specs/) —— 各特性的设计规范（已评审修订）。
- [`plans/`](plans/) —— 对应的实现计划（TDD 步骤）。
- **近期重大架构设计 / 决策记录**（顶层 `*.md`）：
  - [`channel-centric-architecture-design.md`](channel-centric-architecture-design.md) —— channel 中心架构完整设计（**已实现**，见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) §7a/§8/§10）：三层消息、Redis 单后端、删 idle-rewake/wait/去重/FS、lock 同步等待、reply 消解。
  - [`storage-ports-refactor-design.md`](storage-ports-refactor-design.md) —— 存储层 6 端口重构设计（**已实现**，见 ARCHITECTURE §5）。
  - [`wake-direction-keep-asyncrewake.md`](wake-direction-keep-asyncrewake.md) —— 唤醒架构候选 A（**未采纳**，channel-centric 取而代之）。
  - [`wake-direction-keep-channel.md`](wake-direction-keep-channel.md) —— 唤醒架构候选 B（**已被取代**，被 channel-centric 完整设计实现）。
  - [`alias-claim-kv-decouple-design.md`](alias-claim-kv-decouple-design.md) —— 别名认领与锁子系统解耦设计（**已实现**，见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md) §5/§11：AliasStore 独立 KV `alias:<alias>`、不再寄生 LockStore）。
  - [`lock-reply-hook-unification.md`](lock-reply-hook-unification.md) —— Lock/Reply 等待 → asyncRewake 钩子统一（**已实现后又被 channel-centric 取代**：asyncRewake/reply-wait/lock-async 现已删，lock 改同步阻塞、reply 消解为线程化）。

按时间/特性：初始插件（`2026-06-12-neighbors-*`）→ 命令与协作 skill、惰性创建、死会话 GC、userConfig、跨 worktree 作用域（`2026-06-13-*`）。后续增强（状态新鲜度、线程化、限频、注册表韧性等）未单独建档，直接见 [CHANGELOG](../../CHANGELOG.md) 与 ARCHITECTURE。
