---
name: knowledge-routing-docs-vs-memory
description: "How to route captured knowledge — completed/concluded/project-specific facts go to project docs; unfinished work, reusable patterns, and general principles go to memory"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

When capturing knowledge at the end of a task, route it by its nature (user's rule, 2026-06-16):
- **已完成 + 已有结论 + 项目特定细节 → 项目文档**（the project's existing docs structure, e.g. ARCHITECTURE.md). These are stable, settled facts about *this* codebase.
- **尚未完成 + 有重复利用价值 + 通用原则 → 记忆**. In-flight work, transferable patterns, and cross-context principles.

**Why:** Docs are the source-of-truth for concluded project facts a reader/neighbor consults; memory is for what's still open or portable. Mixing them rots both — a half-done item in docs reads as settled; a project-specific conclusion in memory duplicates the doc and drifts.

**How to apply:** Before saving, ask: is it done *and* specific to this project? → docs. Is it unfinished, a reusable pattern, or a general principle? → memory. Never write the same fact to both. Examples of the memory side: [[subagent-consensus-before-reporting]], [[fix-all-comparison-sites]], [[storage-1b-carried-followups]] (unfinished work). When unfinished work later completes, delete its pending memo AND update the living doc, don't just delete — see [[completion-updates-docs]].
