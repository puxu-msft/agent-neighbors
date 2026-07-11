---
name: improve-unprincipled-legacy-behavior
description: "When refactoring, fix non-standardized/unjustified legacy behavior toward the more intuitive/better design instead of preserving it verbatim"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: cf7e1668-06e3-4238-ae88-f336924407ac
---

改动/重构时遇到「没有规范化的内容」——即某个既有做法**既没有强有力的理由、也不是用户当初直接拍板决定的**——不要出于「保持等价」而原样保留它;应主动把它**修复为更符合直觉、更优秀的设计**。这本身是一条原则(与「保住有正当理由的承重契约」并列)。

**Why:** 盲目保留 legacy 行为会把「当时随手写的默认值」固化成永久负债,让代码越来越难以理解;而承重契约(有消费者依赖、有 ADR/用户决策背书的)才值得逐字保住。区分二者的判据是:**这个行为有没有强理由或用户决策撑腰?** 没有 → 改好它;有 → 保住它。

**How to apply:** 在 spec/plan 阶段,对每个「照旧」的选择追问一句「为什么是这样、谁决定的」。若答案是「没人决定、也没理由,只是历史上这么写的」,就把它列为**可改进项**、在计划里明确改为更好的做法(并在 ADR/提交信息里记一句为何改)。本轮实例:`GET /v1/sessions/:id` 旧代码对未知 id 会 lazy-create 一条内存占位——无消费者依赖、无决策背书,遂改为「读不落占位」(更干净、更直觉),而 `_state` 是 plain object、写穿返回活引用等**有消费者依赖的契约**则逐字保住。相关:任务完成后从 `docs/todo/` 移除已完成条目并回写活文档的纪律,见项目 CLAUDE.md 活文档管理段。
