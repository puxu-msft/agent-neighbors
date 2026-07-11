---
name: mutating-reviewer-collides-in-shared-worktree
description: "派做 revert-proof 的复审 subagent 会就地改源文件(临时改代码验测试非空),与主线在同一 worktree 的并发编辑撞车——必须串行化或让复审在副本上做"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 7feaa80d-3841-4eb4-af51-b9f70640663d
---

**教训(2026-07-12,codex_spawn 异步对等收尾时踩到)**:当我用「主线实现 + 后台 subagent 复审」模式,且复审 prompt 要求做 **revert-proof**(临时把修复/守卫改坏、跑测试确认变红、再还原——证明测试非空)时,那个 subagent 会**就地 mutate 源文件**(如 `manager.mjs`),而它跑在**与主线同一个 worktree**里。若我此刻正编辑同一文件(下一个任务),就撞车:Edit 报「file modified since read」、或我读到 reviewer 临时 revert 的坏状态、或我的写覆盖它的 revert / 它的还原覆盖我的写。

**Why:** revert-proof 是好实践(见 [[revert-fix-to-prove-test-non-vacuous]]),但它把「只读复审」变成了「写复审」。后台 `Agent(run_in_background)` 的 reviewer 与主控共享 CWD/worktree,并发写同一批 src 文件 = 经典竞态。本次表现:Task 7 要 flip `manager.mjs` 的 MAX_HANDLES,恰逢 5+6 review 在 `manager.mjs` 做 reapIdle revert-proof,Edit 报 modified-since-read,我才发现 reviewer 正在 mutate。

**How to apply:**
- **串行化**:派了做 revert-proof 的后台 reviewer 后,**别碰它会读/改的源文件**,等它完成通知再编辑那些文件。可先做不相干文件(如另一目录的 docs/scenarios)。本次我把 Task 7 的 `manager.mjs` flip HELD 到 review 回来。
- 或**隔离**:让 reviewer 在**副本/独立 worktree/git stash** 上做 revert-proof,而非 live 树;或复审 prompt 明确「revert-prove 时用 `cp` 备份+还原,且假设主控可能并发编辑、务必精确还原」。
- **也要防污染邻居**:reviewer 的临时 revert 若在共享 main 树,可能被邻居看到坏状态——更该隔离。
- 副作用:reviewer 若崩在 revert 中途,会留下坏源文件——完成后**核实 `git diff` 干净**(本次每次都核了 `git diff --stat` 确认 reviewer 已 restore byte-clean 才继续)。
- 关联 [[revert-fix-to-prove-test-non-vacuous]]、[[sdd-on-shared-main-namespaced-ledger]]、skill `spec-plan-exec-workflow`（完成前无条件对抗复审）；用户级规则「主线实现 + 密集 subagent 核验」模式下这个撞车面尤其常见,因为主控一直在写。
