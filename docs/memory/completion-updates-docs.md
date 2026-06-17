---
name: completion-updates-docs
description: 任务完成时不只删除过时的 pending 记忆，还要把完成的知识更新/添加进常驻活文档（架构文档/README/索引），不能只留一个孤立 spec
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 0e8dc68a-557c-4dcf-aeed-09f30bd4ba83
---

完成一个任务收尾时，清理过时的 pending/待办记忆只是一半；另一半是**把完成的机制/结论更新或添加进相应的常驻项目文档**——架构文档（ARCHITECTURE.md）、README、文档索引等持续维护的「活文档」，而不是仅靠 commit message 或某个一次性设计 spec。

**Why:** 删了 pending 记忆后，如果不更新活文档，完成的机制就只散落在 git history 和某个孤立 spec 里，未来的会话/人从架构文档**看不到**它，等于没沉淀。`knowledge-routing` 说「完成→docs」，但「docs」不能只是一个谁都不会再翻的 spec——要让常驻的架构/索引文档也反映。删记忆是「移除过时」，更新活文档是「沉淀新知」，两者必须配对。（2026-06-16：lock/reply→asyncRewake 完成后我删了 pending 记忆、更新了它自己的 spec，但用户指出还应把这个机制记进相应文档——光删记忆 + 留孤立 spec 不够。）

**How to apply:** 任务完成收尾清单里加一条：「这个完成的机制/决策，未来的人从哪个**常驻**文档能看到？」——若答案只有 git log 或孤立 spec，就去更新 ARCHITECTURE.md / README / 设计索引补上，再删 pending 记忆。see [[knowledge-routing-docs-vs-memory]]。
