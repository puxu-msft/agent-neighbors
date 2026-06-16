---
name: git-fine-grained-staging
description: Always use fine-grained pathspec git add/commit in this repo; never git add -A — concurrent sessions share one working tree
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 2e86b91f-ff02-4ab7-9dcc-689f6b3026a5
---

In the neighbors repo, ALWAYS stage/commit with explicit pathspecs — `git add -- <exact paths>`, `git commit -F <msgfile> -- <exact paths>` (note `-F`/`-m` must come BEFORE `--`). Never `git add -A`, `git add .`, or `git commit -am`. Exclude `refs/`, `tools/`, `.claude/` from staging. A pathspec partial commit (`git commit -- <paths>`) commits only the named files even when other things are staged — use it to grab only your feature's files.

**Why:** This repo is worked on by MULTIPLE concurrent Claude Code sessions sharing ONE working tree and ONE git index (the neighbors plugin coordinates same-repo sessions). Two distinct destructive-op classes bite here:
1. **Broad staging** — `git add -A` / `git commit -am` from either session sweeps the OTHER session's staged-but-uncommitted files into the wrong commit. Happened 2026-06-16: a parallel redis-storage session's commit swept my de-dup files into `8b1d72c "feat(storage)"`, then `git reset HEAD~1` tangled them back into the shared tree. Recovered by committing only my 15 files via pathspec partial commit (`dd70e48`), leaving the storage session's files untouched.
2. **Whole-tree destructive ops** — `git clean -d` / `git restore` / `git reset --hard` on the shared tree destroy OTHER sessions' untracked or unstaged WIP, recoverable only if it was already committed or branched. Happened 2026-06-16: a storage session's subagent mis-edited main's working tree then ran `git clean`, wiping a batch of untracked files. No real loss only because every affected file was already committed (my de-dup in `f596621`) or on a feature branch (`feat/storage-1b`) — pure luck of timing. An unclaimed untracked WIP would have been gone for good.

**How to apply:** Enumerate the exact files your change touched (e.g. from `git status --short -- . ':(exclude)refs' ':(exclude)tools' ':(exclude).claude'`), stage/commit only those by path. NEVER run `git clean`/`git restore`/`git reset --hard` against the shared main tree — they have no pathspec safety for others' WIP; if cleanup is truly needed, `git stash -u` first or do it inside your own `git worktree`. For true isolation between concurrent sessions, prefer `git worktree` per session (implementation subagents especially must operate ONLY in their own worktree, never touch main), or serialize git via the neighbors `lock` tool (`lock(op="acquire", resource="git")`). See [[neighbors-concurrent-sessions]].
