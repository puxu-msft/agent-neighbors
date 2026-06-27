---
name: git-fine-grained-staging
description: 本仓库一律用细粒度 pathspec git add/commit；绝不 git add -A——多会话共享同一工作树
metadata:
  node_type: memory
  type: feedback
  originSessionId: 2e86b91f-ff02-4ab7-9dcc-689f6b3026a5
---

在 neighbors 仓库，**永远**用显式 pathspec 暂存/提交——`git add -- <精确路径>`、`git commit -F <msgfile> -- <精确路径>`（注意 `-F`/`-m` 必须在 `--` **之前**）。绝不用 `git add -A`、`git add .`、`git commit -am`。暂存时排除 `refs/`、`tools/`、`.claude/`。pathspec 部分提交（`git commit -- <paths>`）即使有别的东西已暂存，也只提交点名的文件——用它只抓你这个特性的文件。

**Why:** 本仓库被**多个并发 Claude Code 会话**共用**同一工作树、同一 git index**（neighbors 插件协调同仓会话）。两类破坏性操作会咬人：
1. **宽泛暂存**——任一会话的 `git add -A` / `git commit -am` 会把**另一**会话已暂存未提交的文件扫进错误的提交。2026-06-16 发生过：一个并行 redis-storage 会话的提交把我的 de-dup 文件扫进了 `8b1d72c "feat(storage)"`，随后 `git reset HEAD~1` 又把它们搅回共享树。靠 pathspec 部分提交（`dd70e48`）只提交我那 15 个文件才恢复，没碰 storage 会话的文件。
2. **整树破坏性操作**——对共享树跑 `git clean -d` / `git restore` / `git reset --hard` 会摧毁**别的**会话的 untracked 或 unstaged WIP，只有已提交或已建分支才可恢复。2026-06-16 发生过：一个 storage 会话的 subagent 误编辑了 main 工作树后跑 `git clean`，抹掉一批 untracked 文件。没真丢只因每个受影响文件都已提交（我的 de-dup 在 `f596621`）或在特性分支（`feat/storage-1b`）——纯属时机走运。一个无人认领的 untracked WIP 本会永久丢失。

**How to apply:** 只按精确 pathspec 暂存/提交你这次改动触及的文件，提交前 `git diff --cached --name-status` 验暂存集纯净；**绝不**对共享 main 树跑整树破坏性操作（`git clean`/`git restore`/`git reset --hard`，清理也别用裸 `git stash -u`——会卷走同伴 WIP）；并发会话间优先**每会话一个 `git worktree`** 隔离（实现类 subagent 尤其只能在自己 worktree 干、绝不碰 main），或用 neighbors `lock` 串行化 git。

**命令级配方一律查配套 skill，不在本记忆重复**：pathspec/exclude 暂存、partial stash（`git stash push -u -- <文件>`）、同文件 hunk 共存的 filtered-patch、worktree→lock→pathspec 隔离阶梯，全在 `git-commit-discipline` 插件的 **`avoiding-shared-worktree-conflicts`** skill（与本仓库 `scripts/hooks/git-discipline-guard.mjs` 同源）——做并发编辑前用 Skill 工具调用它取配方。本记忆只管「为什么 + 铁律」。见 [[multi-session-neighbors-coordination-loop]]、[[git-commit-per-stage]]。
