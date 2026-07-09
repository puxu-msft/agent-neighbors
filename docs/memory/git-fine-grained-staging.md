---
name: git-fine-grained-staging
description: 多会话共享工作树的 git 提交纪律——一律细粒度 pathspec、绝不 git add -A(怎么提交);每个绿色阶段就提交、不堆 catch-all(何时提交)。命令级配方与 2026-06-16 事故复盘见 avoiding-shared-worktree-conflicts skill
metadata:
  node_type: memory
  type: feedback
  originSessionId: 2e86b91f-ff02-4ab7-9dcc-689f6b3026a5
---

本仓库被**多个并发 Claude Code 会话**共用**同一工作树、同一 git index**（neighbors 插件协调同仓会话），git 提交纪律因此有两条铁律——**怎么提交**（隔离）与**何时提交**（节奏）：

**怎么提交 · 细粒度 pathspec 隔离：** **永远**用显式 pathspec 暂存/提交（`git add -- <精确路径>`、`git commit -F <msgfile> -- <精确路径>`，`-F`/`-m` 必须在 `--` **之前**），**绝不** `git add -A` / `git add .` / `git commit -am`——否则会把**另一**会话已暂存未提交的文件扫进你的错误提交。提交前 `git diff --cached --name-status` 验暂存集纯净（只我的）。**pathspec 提交一次重命名/移动（`git mv`）必须同时列旧+新两个路径**——`git mv` = 删旧 + 增新两半，pathspec 只列新路径会**只提交增新半、把删旧半留在 index**，于是 HEAD 里旧+新路径重复存在（2026-07-10 归档 REVIEW.md 亲历，需补一条删旧路径的 pathspec 提交才修好）。**绝不**对共享 main 树跑整树破坏性操作（`git clean`/`git restore`/`git reset --hard`）——它们对别人 untracked/unstaged WIP 没有 pathspec 安全、会永久摧毁；清理也别用裸 `git stash -u`（会把同伴 WIP 一并卷进你的 stash）。并发会话间优先**每会话一个 `git worktree`** 隔离（实现类 subagent 尤其只能在自己 worktree 干、绝不碰 main），或用 neighbors `lock` 串行化 git。

**何时提交 · 每阶段落绿即提交：** 每个里程碑/逻辑阶段（一个模块建成测试绿、一批文档成稿）结束就主动 `git commit`，用 conventional commits（`feat/fix/docs/refactor/test/chore: ...`），**不堆 catch-all**、不让红/半成品树长期挡别人；attribution 已全局禁用（`~/.claude/settings.json`），不加 Claude 署名。节奏边界：commit 是常规收尾、**本地 commit 直接做，仅 push / 动 main / 跨会话文件才停下确认**。

**Why:** 用户在别的项目见过我连攒多阶段不提交、全靠用户那个 catch-all 兜底——丢失可追溯的阶段历史、也违 conventional commits；而共享树里宽泛暂存 / 整树破坏更会咬人。**两起 2026-06-16 事故的完整复盘**（broad commit 把别会话 de-dup 文件扫进 `8b1d72c`、靠 pathspec 部分提交 `dd70e48` 恢复；storage 会话的 subagent `git clean` 险些抹掉 untracked WIP，仅因都已提交/已建分支走运没丢）**见 skill 的 incidents 节，不在此重复。**

**命令级配方一律查配套 skill：** pathspec/exclude 暂存、partial stash（`git stash push -u -- <文件>`）、同文件 hunk 共存的 filtered-patch、worktree→lock→pathspec 隔离阶梯，全在 `git-commit-discipline` 插件的 **`avoiding-shared-worktree-conflicts`** skill（该插件同时提供 reactive PreToolUse guard hook + 本 skill，互为正反面）——做并发编辑前用 Skill 工具调用它取配方。本记忆只管「为什么 + 铁律」。见 [[multi-session-neighbors-coordination-loop]]。
