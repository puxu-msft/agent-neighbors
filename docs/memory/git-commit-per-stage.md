---
name: git-commit-per-stage
description: 每完成一个阶段任务就 git commit；不要把多阶段堆到一个 catch-all 提交
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

用户要求：**每完成一个阶段性任务就 `git commit`**，建立提交纪律，而不是攒一大堆让用户自己 lump 成一个 catch-all 提交。

**Why:** 用户在别的项目发现过我连续多个阶段一次 git 都没碰、全靠用户那个 catch-all 兜底——失去了可追溯的阶段历史，也违背 conventional commits 规范。

**How to apply:** 每个里程碑/逻辑阶段（如一个模块建成并测试通过、一批文档成稿）结束时主动提交；用 conventional commits（`feat/fix/docs/refactor/test/chore: ...`）；attribution 已全局禁用（`~/.claude/settings.json`），提交信息不加 Claude 署名。本项目是多会话共享工作树，提交隔离与暂存粒度必须按 [[git-fine-grained-staging]]（pathspec、绝不 `git add -A`）；本条只管「何时提交」的节奏（commit 是常规收尾、本地 commit 直接做，仅 push/动 main/跨会话文件才停确认）。提交隔离的命令级配方见 `avoiding-shared-worktree-conflicts` skill。
