---
name: storage-1b-carried-followups
description: storage 抽象重构（Plan 1B+2/Redis）已完成并合入 main——里程碑/STATUS/交付明细的指针指向权威 roadmap 文档；本记忆只留未文档化的活内核:测试隔离暗坑(aliveState 须设干净临时 env) + runner 选择(用 bun test 非 node --test)
metadata:
  node_type: memory
  type: project
  originSessionId: e3d32aad-0d8c-4288-90f0-700751906181
---

> **【已归档 2026-07-09】现状：landed + 内核已入活文档，故移出活跃召回。** storage 抽象重构（Plan 1B+2/Redis）早已合入 main、follow-up 清空；本记忆仅存的「活内核」（`aliveState` 测试须隔离 `CLAUDE_CONFIG_DIR`、`bun test` 非 `node --test` 的双 runner 隔离模型）**已整合进权威活文档** [`../../../CONTRIBUTING.md` §测试约定](../../../CONTRIBUTING.md)（更完整）。里程碑/STATUS/SHA 仍见下方 roadmap 指针（`../plans/`）。保留正文供溯源；勿据此当作待办。

`neighbors` storage 抽象重构（Plan 1B + Plan 2/Redis，含 Redis 生产收尾）**已完成并合入 main，全部代码 follow-up 已清空**。这是一条**指针**：完整里程碑 / STATUS / 已完成项 / 交付明细（含各 commit SHA）一律见权威 roadmap，不在记忆里复述（按四面路由 [[knowledge-routing-docs-vs-memory]]，项目状态归 docs）：
- **Plan 2/Redis + 生产收尾（A/B/C/D）**：`plugins/intercom/docs/archive/plans/2026-06-16-storage-abstraction-phase2-redis-roadmap.md`。
- **Plan 1B**：`plugins/intercom/docs/archive/plans/2026-06-16-storage-abstraction-phase1b-roadmap.md` 的 STATUS 段。

唯一**未在 roadmap 文档里、仍需随手记得的操作性内核**——留在记忆是因为它是写测试时反复要用的隔离纪律：

- ⚠️ **helpers 测试隔离暗坑**：`tests/helpers.mjs` 的 `registerActive` / `localPidLiveness` 在 `CLAUDE_CONFIG_DIR` 未设时读真实 `~/.claude/sessions` → 活性判定不确定。**任何用 `aliveState` 的测试必须设干净临时 `CLAUDE_CONFIG_DIR` + `INTERCOM_PROJECT_DIR`**。

- ⚠️ **跑测试用 `bun test`、别用 `node --test`**：项目 runner 是 `bun test tests/`（package.json `test`）。`node --test` 会把顶层 `test()` **并发**跑，而本仓库测试在 `beforeEach` 里改全局 `process.env.INTERCOM_PROJECT_DIR`/`CLAUDE_CONFIG_DIR` → 并发会话互相踩 env，给出**假失败**（如 alias-claim/gc 测试随机挂、单独跑又过）。`bun test` 不踩。两个连带 cwd 陷阱：① `bun test tests/` 必须**在 `plugins/intercom/` 下跑**（在仓库根跑会扫到 174 个无关文件全红）；② 调试单测可 `node --test --test-force-exit`（FS-only 测试有悬挂 handle 会让 node 不退出，force-exit 才看得到结果）。

共享树 / 提交隔离纪律见 [[git-fine-grained-staging]]。
