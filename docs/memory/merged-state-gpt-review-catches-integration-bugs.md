---
name: merged-state-gpt-review-catches-integration-bugs
description: 逐件评审全部通过仍不代表集成正确；对并发状态机用真 GPT 异血统做合并态对抗复审，并以真实 manager/McpServer 捕获探针与 mutation 独立于自洽测试验证，能揭出单件上下文看不见的集成缝隙
metadata:
  node_type: memory
  type: feedback
---

2026-07-12 至 2026-07-13，codex 高层意图面 + pull/push 模式化重构的 8 个 Phase 均经逐件评审 Approved，但最终合并态评审仍发现 2 个 Critical：`pushedFullSeqs` 按 handle 全局去重，使子代理触发默认 push 后再 `poll` 取不到 completion；`categories` 虽贯通消费过滤，却没有贯通 push 出口。这两处都是跨模块、跨消费者或跨出口的集成缝隙，单看任一 Phase 都不显眼。**逐件评审（per-item review）不等于合并态评审（merged-state review）；前者证明局部改动成立，后者才验证组合后的系统合同。**

真 GPT 异血统 reviewer（`gpt-souls`／真实 codex）对**并发状态机**尤其有价值。Phase 3 的 completion／terminal ownership 连续 8 轮对抗复审，逐层发现 8 个真实并发缺陷：`collected` 跨 turn 泄漏、normal/backstop 双推竞争、迟到 lifecycle 污染新 turn、stale interrupt 清除新 turn、固定 8-claim 窗口把 exactly-once 降级、gate 双层状态造成假 pin、await race 旁路、最终根因是 session 与 handle 各自接受 lifecycle。每轮都沿新证据收紧 ownership，最终以 **session 单一 lifecycle acceptance source** 结构性根治，而不是叠加局部补丁。

关键验证手法不是只读代码，也不是只跑现有测试。reviewer 应使用**真实 `manager`／`McpServer` 捕获探针 + mutation**，从真实生产链路捕获 `notifications/claude/channel`，并故意破坏关键条件确认测试会红。现有测试若在同一进程内用相同假设模拟多消费者，可能因生产代码与 oracle 共享错误心智而自洽照绿；合并态必须另建独立探针，覆盖跨消费者、跨出口、快完成竞态和字段投影接缝。

`gpt-souls` 操作纪律：

- **不要给 `gpt-souls` 加 `model` 覆盖。** 覆盖会抹掉 soul 自带的真实 GPT 异血统，退化成 Sonnet，失去跨模型盲区互补。
- 后端偶发 API 中断或模型路由错误（实遇 `gpt-5.5`／`gpt-5.6-sol`）可能留下半成品。先核磁盘；若确有残留，只对本任务明确文件用精确 pathspec 恢复到干净基线，再用自足任务重派，绝不做整树 restore。
- agent transcript 丢失时不要依赖 `resume` 的残缺上下文；新派 reviewer／fixer，并在任务里完整携带范围、基线、已知不变量、验证命令与禁碰文件。

项目事实与完整实施轨迹见 `claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md`、`claude-remote-3rd/docs/plans/2026-07-12-codex-highlevel-face-plan.md`，逐轮 ledger 见 `.superpowers/sdd/codex-two-layer-progress.md`。子代理为何必须使用 pull 的底层 push-routing 事实已单独记录在 [[subagent-shares-session-mcp-server]]，本条不重复该机制。
