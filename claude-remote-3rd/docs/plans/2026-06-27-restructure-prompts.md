# Restructure & maturation — execution index + per-stage prompts
# 重构与成熟化 —— 执行索引 + 各阶段提示

This is the entry point for executing the `claude-remote-3rd` restructure. Read order: the **decision record** (why), the **spec** (what), then each **stage plan** (how, task-by-task). Each stage has a paste-able kick-off prompt below; run stages in order (0→5), each leaving the tree green before the next.

这是执行 `claude-remote-3rd` 重构的入口。阅读顺序:**决策记录**(为何)、**spec**(是什么)、再各 **stage plan**(怎么做、逐任务)。每阶段下有可粘贴的 kick-off 提示;按序跑(0→5),每阶段让树保持绿再进下一个。

## Documents / 文档

- Decisions: [`../decisions/2026-06-27-restructure-and-maturation.md`](../decisions/2026-06-27-restructure-and-maturation.md) — ADR-001…016 + stability dashboard.
- Spec: [`../specs/2026-06-27-restructure-and-maturation.md`](../specs/2026-06-27-restructure-and-maturation.md) — architecture, maturity bar, migration map, staging.
- Stage plans: [stage-0](2026-06-27-stage-0-ccr-ingress.md) · [stage-1](2026-06-27-stage-1-rc-bridge-engine.md) · [stage-2](2026-06-27-stage-2-rc-bridge-api-broker.md) · [stage-3](2026-06-27-stage-3-managed-agents-api-core.md) · [stage-4](2026-06-27-stage-4-managed-agents-api-drivers.md) · [stage-5](2026-06-27-stage-5-composition-and-docs.md)

## Execution discipline / 执行纪律

This is a shared git worktree (multiple peer sessions). Per the project CLAUDE.md: stage only with precise pathspec (`git add -- <paths>`, never `git add -A`); commit per green stage; coordinate before touching shared files. Each stage plan's commits already use fine-grained pathspecs. Prefer subagent-driven-development (fresh subagent per task + review between tasks).

这是共享 git 工作树(多同伴会话)。按项目 CLAUDE.md:只用精确 pathspec 暂存(`git add -- <paths>`,绝不 `git add -A`);每阶段落绿即提交;碰共享文件前先协调。各 stage plan 的提交已用细粒度 pathspec。优先 subagent-driven-development(每任务一个新 subagent + 任务间复审)。

---

## Per-stage prompts / 各阶段提示

### Stage 0
```
Execute docs/plans/2026-06-27-stage-0-ccr-ingress.md task-by-task using the
superpowers:subagent-driven-development skill. Goal: rename ingress -> ccr-ingress,
unify on Bun, rewire control's 3 cross-module refs. Do NOT delete control's
data-plane.mjs (that is Stage 2). Exit when: ccr-ingress byte-guard self-check is
green and `grep -rnE "(\.\./)+ingress/" control/ ccr-ingress/` is empty. Use precise
pathspec commits only.
```

### Stage 1
```
Execute docs/plans/2026-06-27-stage-1-rc-bridge-engine.md task-by-task using
superpowers:subagent-driven-development. Goal: greenfield rc-bridge/engine — a
lease-reclaiming work-queue + file-backed persistence + byte-pinned work builders,
each TDD'd (failing test first). control/ stays untouched. Exit when:
`cd rc-bridge && bun test` is green incl. the restart-resume and reclaim tests.
```

### Stage 2
```
Execute docs/plans/2026-06-27-stage-2-rc-bridge-api-broker.md task-by-task using
superpowers:subagent-driven-development. Goal: migrate control -> rc-bridge/{api,broker}
on the Stage-1 engine; delete the duplicate data-plane + state + work (ADR-016);
retire control/. The real-worker joint E2E (`RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs`
-> "E2E-OK") is the acceptance oracle. Exit when self-checks + spawn-contract +
joint E2E are green and control/ is gone.
```

### Stage 3
```
Execute docs/plans/2026-06-27-stage-3-managed-agents-api-core.md task-by-task using
superpowers:subagent-driven-development. Goal: migrate sessions -> managed-agents-api/
{core,routes,cloud-driver} and mature it — persisted catalog (survives restart),
list endpoints + pagination, referential integrity (reject unknown env/agent). The
official @anthropic-ai/sdk oracle suite must stay green. Exit when `bun test` is
green incl. the new maturity tests and sessions/ is gone.
```

### Stage 4
```
Execute docs/plans/2026-06-27-stage-4-managed-agents-api-drivers.md task-by-task using
superpowers:subagent-driven-development. Goal: api-compat version seam (identity 2026-04
+ register point, NO 2025-11 branch), bridge-driver delegating to rc-bridge, and
POST /v1/sessions env-type dispatch. Optionally run the billed bridge-turn E2E. Exit
when `bun test` is green and the cloud path (SDK oracle) is unchanged.
```

### Stage 5
```
Execute docs/plans/2026-06-27-stage-5-composition-and-docs.md task-by-task using
superpowers:subagent-driven-development. Goal: one-server co-mount composition, then
the deferred doc-surface migration (README mermaid+links, roles.md, ROADMAP, CHANGELOG,
root package.json) and a repo-root re-grep clean of stale member-dir names. Exit when
every member's oracle is green, both billed E2Es pass, and no stale ingress/control/
sessions member-dir reference survives.
```
