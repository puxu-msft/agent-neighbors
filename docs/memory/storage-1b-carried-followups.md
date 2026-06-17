---
name: storage-1b-carried-followups
description: storage 抽象重构（Plan 1B+2）的活 follow-up 跟踪；已完成的里程碑/恢复状态/交付明细见权威 roadmap 文档，不在此重复
metadata:
  node_type: memory
  type: project
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

`neighbors` storage 抽象重构（Plan 1B + Plan 2/Redis，含 Redis 生产收尾）**已完成并合入 main**。完整里程碑/STATUS/交付明细见权威 roadmap：
- **Plan 2/Redis + 生产收尾（A/B/C/D）**：`docs/superpowers/plans/2026-06-16-storage-abstraction-phase2-redis-roadmap.md`。
- **Plan 1B**：`docs/superpowers/plans/2026-06-16-storage-abstraction-phase1b-roadmap.md` 的 STATUS 段（`d604b39`/298 全绿、tmp-leak 修复 `0835bf7`）。

本记忆只留**仍活着的 follow-up**（已完成的不再列、均见上面 roadmap：gc-on-Redis ✅、status 端口化 ✅、P6.2b chancursor/channel-server `_order` ✅、C-1 孤儿泄漏 ✅`143577e`、build.mjs 漂移 ✅、find-session 时间炸弹 ✅、find-session-on-Redis ✅`ba643d2`、claim new∩cur 对账 ✅`eb8c309`——至此**全部代码 follow-up 已清空**）：

- ⚠️ **helpers 暗坑（操作性告警，留着有用）**：`tests/helpers.mjs` 的 `registerActive`/`localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时读真实 `~/.claude/sessions` → 活性判定不确定。**任何用 `aliveState` 的测试必须设干净临时 `CLAUDE_CONFIG_DIR` + `NEIGHBORS_PROJECT_DIR`**。

共享树/构建纪律（bundle 须在 canonical 检出构建、实现 subagent 只在自己 worktree 干活）见 [[git-fine-grained-staging]]。
