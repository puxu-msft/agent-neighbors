---
name: knowledge-routing-docs-vs-memory
description: 收尾时如何归类知识——已完成/已有结论/项目特定 → 项目文档；尚未完成/可复用/通用原则 → 记忆；不在两处重复
metadata:
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

任务收尾沉淀知识时，按其性质归类（用户规则，2026-06-16）：
- **已完成 + 已有结论 + 项目特定细节 → 项目文档**（项目既有的文档结构，如 ARCHITECTURE.md）。是关于*本仓库*的稳定、已定论的事实。
- **尚未完成 + 有重复利用价值 + 通用原则 → 记忆**。在途工作、可迁移的模式、跨上下文的原则。

**Why:** 文档是读者/邻居查阅已定论项目事实的真相源；记忆放仍未决或可移植的东西。混在一起两边都烂——半成品写进文档会被当成已定，项目特定结论写进记忆会与文档重复并漂移。

**How to apply:** 保存前先问：它**既**已完成**又**项目特定？→ 文档。它未完成 / 是可复用模式 / 是通用原则？→ 记忆。同一事实绝不两处都写。记忆侧的例子：[[subagent-consensus-before-reporting]]、[[fix-all-comparison-sites]]、[[storage-1b-carried-followups]]（未完成工作）。未完成工作日后完成时，删掉其 pending 记忆**并**更新活文档，别只删——见 [[completion-updates-docs]]。
