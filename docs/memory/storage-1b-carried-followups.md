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

**带给 Plan 2（Redis）/ 快速跟进项——未做：**
- **tmp-leak（仍未决，真实缺陷）：** `atomicWriteJson`/`renameWithRetry`（`common/lib/store.mjs`）在最终 throw 时不 `unlinkSync(tmp)` → 长跑 tmp 泄漏。快修：rethrow 前 `try{unlinkSync(tmp)}catch{}`。
- **§7a 别名原子认领（推迟到 Plan 2）：** 跨机别名冲突修复（两台机器选同一别名）。FS 上 `generateAlias`+`onlineAliases`-去重已够。Plan 2：经 `LockStore.tryCreate` 原子认领（id 字符集 workaround）+ gcDeadSessions 回收。
- **Redis 锁注意（Plan 2 阻断项）：** 跨 id 重叠锁的"不双授予"证明依赖 FS store 操作是**同步体**的。Redis 异步网络操作会**破坏**它。Plan 2 必须按 **canonical-prefix**（非 lockId）串行化重叠 acquire，或服务端原子（Lua）+ 加并发重叠测试。
- **claim new∩cur 对账：** claim 现已在投递中 live（M2b）。为崩溃窗口（wx-create-cur 后 unlink-new）加启动对账。边缘情形。
- **M3 测试缺口：** 跨 id 并发重叠锁测试（FS 保证靠推理证明、未测）。
- **M4 有界行为：** 一个崩溃的锁持有者、其注册表条目消失但 beat 仍新鲜 → TTL 后（≤1800s）才回收、非立即。已接受；记录在案。
- **helpers 暗坑（既有）：** `tests/helpers.mjs registerActive` 在 `CLAUDE_CONFIG_DIR` 未设时写真实 `~/.claude/sessions`；临时 harness 必须设它。

**过程教训（关键）：**
- **bundle 与环境相关：** worktree 构建的 `*.bundle.mjs` 与 main 构建的字节不同 → ff 后 main 上 `bundle-freshness` 失败。**永远**在 canonical 检出（非 worktree）重建 bundle。（见 [[git-fine-grained-staging]]。）
- 一个 M2b 实现 subagent 曾编辑共享 main 检出 + 跑 `git clean`（已全部恢复）。每个实现 subagent **必须**确认 `git branch --show-current`、只在自己 worktree 里干、绝不碰共享 main 检出、绝不 `git clean`/`reset`/`stash` 共享树。

Build 注记：编辑 `common/lib/*` 需 `npm run build`（镜像到 `scripts/lib/` 含 `storage/`、重建 2 个 bundle）；`bundle-freshness.test.mjs` 对两者做字节断言。
