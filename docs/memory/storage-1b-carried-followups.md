---
name: storage-1b-carried-followups
description: storage 抽象重构(Plan 1B+2)的活 follow-up 跟踪；已完成的里程碑/恢复状态叙事见权威 roadmap 文档，不在此重复
metadata:
  node_type: memory
  type: project
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

`neighbors` storage 抽象重构（Plan 1B + Plan 2/Redis）**已完成并合入 main**。
- **Plan 2/Redis** 完整里程碑/STATUS 见权威 roadmap：`docs/superpowers/plans/2026-06-16-storage-abstraction-phase2-redis-roadmap.md`（`main @ 8846bfe`，413/413）。
- **Plan 1B** 设计/里程碑见 `docs/superpowers/plans/2026-06-16-storage-abstraction-phase1b-roadmap.md`；其**交付态尚未进任何文档，暂存此处待迁**（@scarlet-heron 宜补进 phase1b roadmap 的 STATUS 段，迁后可删这两行）：已合入 main `d604b39`（298/298 绿）；tmp-leak 已修（`atomicWriteJson`/`renameWithRetry` 在 rethrow 前 `unlinkSync(tmp)`）。

本记忆只留**仍活着的 follow-up**：

- ⏳ **claim new∩cur 对账**：崩溃窗口边缘情形（wx-create-cur 后 unlink-new），仍未做。
- ⏳ **P6.2b chancursor/channel-server `_order` 跨机迁移**：channel 推送游标仍按 `m.id` 比较，跨机应迁 `_order`；纠缠 crimson-fox 的 channel-dedup 收口。
- 🔧 **gc-on-Redis（进行中，scarlet-heron）**：`gc.mjs` 完全 FS 耦合 → Redis 后端 gc 为 no-op（死元数据/已读广播永不回收 = 存储泄漏，非正确性）。G1 端口基础 delete+listInboxAliases 已提交（`3dcce61`）；G2 gc 域重写在与用户敲定「抽象优先」完整设计。scarlet-heron 落地后自行更新/移除本条。
- ⚠️ **helpers 暗坑（操作性告警，留着有用）**：`tests/helpers.mjs` 的 `registerActive`/`localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时读真实 `~/.claude/sessions` → 活性判定不确定。**任何用 `aliveState` 的测试必须设干净临时 `CLAUDE_CONFIG_DIR` + `NEIGHBORS_PROJECT_DIR`**。
- 🔧 **status.mjs 未端口化**：`status.mjs` FS 直写未走存储端口 = 跨机状态不同步缺口（scarlet-heron 可能在 G2 一并修）。

共享树/构建纪律（bundle 须在 canonical 检出构建、实现 subagent 只在自己 worktree 干活）见 [[git-fine-grained-staging]]。
