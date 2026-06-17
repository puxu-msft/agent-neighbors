---
name: storage-1b-carried-followups
description: storage 抽象重构（Plan 1B+2/Redis）已完成并合入 main——里程碑/STATUS/交付明细的指针指向权威 roadmap 文档；本记忆只留唯一未文档化的活内核:helpers 测试隔离暗坑
metadata:
  node_type: memory
  type: project
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

`neighbors` storage 抽象重构（Plan 1B + Plan 2/Redis，含 Redis 生产收尾）**已完成并合入 main，全部代码 follow-up 已清空**。这是一条**指针**：完整里程碑 / STATUS / 已完成项 / 交付明细（含各 commit SHA）一律见权威 roadmap，不在记忆里复述（按四面路由 [[knowledge-routing-docs-vs-memory]]，项目状态归 docs）：
- **Plan 2/Redis + 生产收尾（A/B/C/D）**：`docs/superpowers/plans/2026-06-16-storage-abstraction-phase2-redis-roadmap.md`。
- **Plan 1B**：`docs/superpowers/plans/2026-06-16-storage-abstraction-phase1b-roadmap.md` 的 STATUS 段。

唯一**未在 roadmap 文档里、仍需随手记得的操作性内核**——留在记忆是因为它是写测试时反复要用的隔离纪律：

- ⚠️ **helpers 测试隔离暗坑**：`tests/helpers.mjs` 的 `registerActive` / `localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时读真实 `~/.claude/sessions` → 活性判定不确定。**任何用 `aliveState` 的测试必须设干净临时 `CLAUDE_CONFIG_DIR` + `NEIGHBORS_PROJECT_DIR`**。

共享树 / 提交隔离纪律见 [[git-fine-grained-staging]]。
