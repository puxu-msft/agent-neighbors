---
name: sdd-on-shared-main-namespaced-ledger
description: "在共享 main 工作树上跑 subagent-driven-development（SDD）：台账/brief/report/package 全部按特性命名空间（加特性后缀、progress-<feature>.md），别用默认单文件 progress.md 覆盖同伴在途的 SDD；review package 用「我的提交的父..我的提交」不用 recorded-BASE..HEAD；每 task 提交前 git diff --cached 验暂存集纯净"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 32b58936-3d13-4b32-90c6-2dac10606c5b
---

2026-07-11 用协调者身份跑 SDD(superpowers:subagent-driven-development)实施 codex-active-messaging（7 task + 最终 fix），在**共享 main 工作树**（多同伴并发提交）上，踩到并绕过了两个 SDD-默认与共享树的冲突。

**Why:** SDD 技能默认用**单一** `.superpowers/sdd/progress.md` 台账 + `task-N-brief.md`/`review-<range>.diff` 等固定名工件。但共享树里**同伴可能正用同一个 progress.md 跑另一个特性**（本次 `.superpowers/sdd/progress.md` 已被同伴的 channel-self-probe 占用、还在 Task 6/final review 阶段）。默认行为会覆盖同伴的恢复地图=摧毁其 SDD 进度。且 SDD 技能的 `review-package BASE HEAD` 默认建议 recorded-BASE..HEAD，但共享 main 上同伴提交会 interleave 进 HEAD，污染 review 范围。

**How to apply:**
- **台账命名空间**：用 `progress-<feature>.md`（如 `progress-codex-active-messaging.md`），不碰默认 `progress.md`；开工先 `cat .superpowers/sdd/progress.md` 看有没有同伴在途 SDD。
- **工件命名空间**：task-brief/report/review-package 全传显式 OUTFILE 带特性后缀（如 `task-N-brief-cam.md`、`review-taskN-cam.diff`，此处 `cam` 即 codex-active-messaging 的特性后缀），避免与同伴固定名工件互撞。
- **review package 范围**：用 `my-commit^..my-commit`（单 task 单提交）或**自己连续提交链的首尾**（本次特性链 c8f4723..a995320 全连续、无同伴 interleave，才可整段），**核实链连续**（逐 commit `git log --oneline <mine>~1 <mine>` 看 parent 是不是我上一个提交）再用整段；别默认 recorded-BASE..HEAD（HEAD 可能被同伴推顶）。
- **每 task 提交纯净**：implementer/fixer dispatch 里写死 pathspec `git add -- <明确路径>` + 提交前 `git diff --cached --name-status` 验只含本 task 文件（同伴 dirty WIP 常在，别卷入）。
- **billed 真机 task**：用户长期预批准真后端 billed([[billed-real-backend-preapproved]])，直接授权 implementer 跑、别降级成确认题；门控 env flag（如 `CODEX_BROKER_E2E_BILL=1`）+ 真机首跑失败先怀疑 harness 超时写法/环境竞态（本次撞「首-turn-wedge」环境级竞态，warm-up 绕过）而非产品坏。
- **模型分档**（SDD 技能纪律）：plan 含完整代码的机械转写用 haiku；多文件集成/判断用 sonnet；最终合并态复审用最强（opus）。reviewer 别预判/压低 finding 严重度，发现就报、在 review loop 里裁。
- 关联 skill `git-preference:coordinating-a-shared-git-worktree`（收尾按归属 triage、不 clobber 同伴、pathspec 隔离）、skill `spec-plan-exec-workflow`（完成前无条件对抗复审）、[[mutating-reviewer-collides-in-shared-worktree]]。
