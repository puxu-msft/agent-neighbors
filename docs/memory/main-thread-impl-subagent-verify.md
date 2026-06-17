---
name: main-thread-impl-subagent-verify
description: 用户偏好实现在主线做（紧控制）+随时拉 subagent audit/review/check（密集独立核验层）；不必把实现外包给 subagent；大阶段在主线继续而非动辄换会话，上下文预算自己管
metadata: 
  node_type: memory
  type: feedback
  originSessionId: d4acf9ab-4d36-4545-ad57-27dc66038d5d
---

用户的工作法偏好（跨项目校准）：**实现自己在主线做，核验密度才是重点**。别把「subagent-driven 执行」机械理解成「把实现外包给 subagent」——用户不要实现外包。

**Why:** 用户认可 review / audit 轴（独立 oracle、ROI-override、多视角审计）是强项，要的是把这种**核验强度保持在主线实现的全程**，而不是改变「谁来写代码」。精细 / byte-identical 重构尤其要主线紧控制，subagent 反而有破坏风险（见 [[git-fine-grained-staging]] 提到 subagent 误碰共享树的风险）。

**How to apply:**
- 默认**自己在主线实现**；每写完一个语义单元（甚至中途拿不准时）**主动拉 subagent 审/核/对**——频率宁高勿低，不必等到 commit 前那一次。把「随时 double-confirm」当常态。
- 派 subagent 仍按 [[long-term-correctness-over-roi]] 显式写裁判轴；核验仍按 [[self-consistent-needs-independent-oracle]] 用独立 oracle；承重交付按 [[review-on-completion]] 多视角并行审。
- 大阶段：主线继续，但**自己**盯上下文预算（必要时 compact / 精简），别拿「换 fresh context」当推进受阻的借口。
