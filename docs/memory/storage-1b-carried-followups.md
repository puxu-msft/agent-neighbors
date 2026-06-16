---
name: storage-1b-carried-followups
description: storage 抽象 Plan 1B 工作（分支 feat/storage-1b）的恢复状态 + 遗留跟进项
metadata:
  node_type: memory
  type: project
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

`neighbors` 的 storage 抽象重构。**状态：Plan 1B 已完成——已 merge 到 `main`（`d604b39`），298/298 绿，build 干净。** 在 worktree `feat/storage-1b` 做；M7 合并它（唯一冲突是 `deliver.mjs`——main 的 `shortRef` hasReply 修复与我的 async 改写结合；`find-session.mjs` 已 async 适配；bundles 在 main 重建）。

**1B 交付了什么（M0–M7，每步都经对抗复审）：** 所有 consumer 接到 5 个 async storage port（Message/Lock/KV/Liveness/Watch，位于 `common/lib/storage/`）。Win32 加固（O_EXCL claim、deadline rename-retry）；build 递归把 `common/lib/storage/` 镜像进裸钩子的 `scripts/lib/`；locks→LockStore+lease(ABA)+withKeyLock 串行化；liveness 从 PID 注册表反转为 beat-新鲜度（§6.0）+ 同机 PID 快路径，可寻址性=`!=DEAD`（§6c）；watch→WatchPort+ambient beat+机器域 pidfile；gc 按 content-ts（claimed_ts/beat_ts）保留、mtime 兜底。

**带给 Plan 2（Redis）/ 快速跟进项——状态（Plan 2 已于 2026-06-16 完成，merge 到 `main @ 8846bfe`，413/413，详见 `docs/superpowers/plans/2026-06-16-storage-abstraction-phase2-redis-roadmap.md` 的 STATUS 段）：**
- ✅ **tmp-leak**：已修（rethrow 前 unlink tmp）。
- ✅ **§7a 别名原子认领**：P6.3 完成（自愈式 `LockStore.tryCreate`+aliveState 死者回收+启动宽限；新 `common/lib/alias-claim.mjs`）。
- ✅ **Redis 锁不双授**（曾标 Plan 2 阻断项）：P6.1 解决，但**不是**按 canonical-prefix 串行化——经对抗审查改为**单段原子 Lua 提交**（reclaimable/overlap 判定留 JS 保 per-port 混用；Lua 只做偷+残留重叠即中止+SET NX）。含 Lua guard 镜像 isLockRec（holder_alias）+ 同 canonical DEAD 回收修复。
- ✅ **M3 测试缺口**：P6.1 补（嵌套链并发单赢者 + 域层竞速 + 异形记录 parity）。
- ⏳ **claim new∩cur 对账**：仍未做（崩溃窗口边缘情形，wx-create-cur 后 unlink-new）。
- ⏳ **P6.2b chancursor `_order`**（新）：`chancursor.mjs`/`channel-server.mjs` 推送游标仍按 `m.id`，跨机应迁 `_order`；非硬阻塞，纠缠 crimson-fox 的 channel-dedup，已知会。
- ⏳ **gc-on-Redis**（新）：`gc.mjs` 完全 FS 耦合 → Redis 后端 gc 为 no-op，死元数据/已读广播永不回收（存储泄漏，非正确性）。需把 gc 三件套改经端口。
- ⚠️ **helpers 暗坑（既有，P6.5 又踩）：** `registerActive`/`localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时读真实 `~/.claude/sessions` → 活性判定不确定。**任何用 aliveState 的测试必须设 clean temp `CLAUDE_CONFIG_DIR`+`NEIGHBORS_PROJECT_DIR`**（redis 域/跨机测试已加）。
- **M4 有界行为：** 崩溃锁持有者注册表项消失但 beat 仍新鲜 → TTL（≤1800s）后才回收，非立即。已接受、记录在案。

**过程教训（关键）：**
- **bundle 与环境相关：** worktree 构建的 `*.bundle.mjs` 与 main 构建的字节不同 → ff 后 main 上 `bundle-freshness` 失败。**永远**在 canonical 检出（非 worktree）重建 bundle。（见 [[git-fine-grained-staging]]。）
- 一个 M2b 实现 subagent 曾编辑共享 main 检出 + 跑 `git clean`（已全部恢复）。每个实现 subagent **必须**确认 `git branch --show-current`、只在自己 worktree 里干、绝不碰共享 main 检出、绝不 `git clean`/`reset`/`stash` 共享树。

Build 注记：编辑 `common/lib/*` 需 `npm run build`（镜像到 `scripts/lib/` 含 `storage/`、重建 2 个 bundle）；`bundle-freshness.test.mjs` 对两者做字节断言。
