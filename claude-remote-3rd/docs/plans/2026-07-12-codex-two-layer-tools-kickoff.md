# Kickoff — codex 工具两层化 + 双层 ring filter 实施

把这段作为新会话的开始指令(或本会话继续)。

---

你要实施 codex-subagent 插件的「工具两层化 + 双层 ring filter」重构。

**先读:**
1. 计划:[claude-remote-3rd/docs/plans/2026-07-12-codex-two-layer-tools-plan.md](2026-07-12-codex-two-layer-tools-plan.md)（分 6 Phase,TDD,含完整代码与命令）
2. 规格:[claude-remote-3rd/docs/spec/2026-07-12-codex-two-layer-tools.md](../spec/2026-07-12-codex-two-layer-tools.md)（what & why,含两轮对抗评审加固的实现约束）

**核心约束(计划 Global Constraints,务必遵守):**
- **改 broker 源**（`claude-remote-3rd/codex-broker/src/`），**绝不**直接编辑 `plugins/codex-subagent/` 的 vendored 拷贝;每 Phase 收尾 `cd plugins/codex-subagent && bun scripts/sync-core.mjs` 再生成。
- 核心文件保持 sdk/zod-free;强制核心类别 `message`/`gate`/`error` 两层恒通过;单一 `category` 分类维度(禁止新增 EVENT kind)。
- 共享 worktree 提交纪律:精确 pathspec、`git add -- <paths>`、禁 `-A`/`-am`、提交前 `git diff --cached --name-status` 验暂存。
- grep 用 `rg -uu`/`grep -a`（仓库 grep 是 ugrep -I,跳过含 NUL 的 manager.mjs）。
- 工具总数 10 → 11。

**三处对抗评审揪出的陷阱(计划已给确切代码,别踩):**
- **B1 双推/空 snapshot**：`distillTurn` 是三重开关。累积器复位迁 `TURN_STARTED`、删折叠门无条件累积、spawn turn 用换名的 `suppressNudge` 抑制通用 nudge（否则 rich 帧 + nudge 双推、raw turn await 拿空 text）。见 Phase 2。
- **M1 入口 filter 顺序不变量**：入口 gate 只 gate `_push`,必须排在 gate 分支 / lifecycle 追踪 / 累积器**之后**（否则打断 watchdog 计时与 await 收敛）。见 Phase 3 Step 3。
- **M2 await 防丢边**：`raceTurnCompletion` 注册监听器后立即复检 `activeTurnId==null || lastFinalizedSnapshot`。见 Phase 4 Step 3。

**执行方式：** 优先 subagent-driven（每 Phase/Task 派新 subagent + 两阶段评审）。逐 Phase TDD：写失败测试 → 验证失败 → 实现 → 验证通过 → 再生成 vendored → 提交。每 Phase 是独立可测交付物。

**收尾（计划末节）：** 合并态评审 + billed 真机验收（富类别 payload 形态,已预授权直接跑）+ 活文档同步 + MEMORY.md 改名指针。

从 Phase 1 开始。
