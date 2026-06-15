---
name: git-fine-grained-staging
description: Always use fine-grained pathspec git add/commit in this repo; never git add -A — concurrent sessions share one working tree
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 2e86b91f-ff02-4ab7-9dcc-689f6b3026a5
---

In the neighbors repo, ALWAYS stage/commit with explicit pathspecs — `git add -- <exact paths>`, `git commit -F <msgfile> -- <exact paths>` (note `-F`/`-m` must come BEFORE `--`). Never `git add -A`, `git add .`, or `git commit -am`. Exclude `refs/`, `tools/`, `.claude/` from staging. A pathspec partial commit (`git commit -- <paths>`) commits only the named files even when other things are staged — use it to grab only your feature's files.

**Why:** This repo is worked on by MULTIPLE concurrent Claude Code sessions sharing ONE working tree and ONE git index (the neighbors plugin coordinates same-repo sessions). A broad `git add -A` / `git commit -am` from either session sweeps the OTHER session's staged-but-uncommitted files into the wrong commit. This actually happened (2026-06-16): a parallel redis-storage session's commit swept my de-dup files into `8b1d72c "feat(storage)"`, then `git reset HEAD~1` tangled them back into the shared tree. Recovered by committing only my 15 files via pathspec partial commit (`dd70e48`), leaving the storage session's files untouched.

**How to apply:** Enumerate the exact files your change touched (e.g. from `git status --short -- . ':(exclude)refs' ':(exclude)tools' ':(exclude).claude'`), stage/commit only those by path. For true isolation between concurrent sessions, prefer `git worktree` per session, or serialize git via the neighbors `lock` tool (`lock(op="acquire", resource="git")`). See [[neighbors-concurrent-sessions]].
