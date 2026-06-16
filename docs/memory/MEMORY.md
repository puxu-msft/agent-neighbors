# Memory Index

- [channel 推送恒可用（已打补丁）](channels-always-available-patched.md) — 用户给 CC 打了补丁，claude/channel 推送恒落地；本环境别再纠结 allowlist/flag 门控
- [细粒度 git 暂存](git-fine-grained-staging.md) — 一律 pathspec `git add/commit -- <paths>`，绝不 `git add -A`；多会话共享一个工作树/index
- [协调要带 expects_reply](neighbors-coordination-expects-reply.md) — 需要邻居确认才闭环时，发送带 `expects_reply: true`；裸消息会被吸收、不回
- [报告前先与 subagent 达成共识](subagent-consensus-before-reporting.md) — 审计/复审/修复方案在向用户报告与实施前，先经独立对抗 subagent 复审达成共识（发现与方案都要过）
- [修全部比较点](fix-all-comparison-sites.md) — 归一化键/id 粒度类 bug 常在多处比较点复发，grep 全仓逐处修，别只修显眼那处
- [知识归类：文档 vs 记忆](knowledge-routing-docs-vs-memory.md) — 已完成/已有结论/项目特定 → 项目文档；未完成/可复用/通用原则 → 记忆；不两处重复
- [记忆用中文写](memory-write-in-chinese.md) — 我自建/改的记忆正文与 description 一律中文；name slug 保持 kebab-ASCII；邻居的英文记忆不擅改
- [完成时更新文档](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档(ARCHITECTURE/README/索引)，不留孤立 spec
- [storage 重构活 follow-up](storage-1b-carried-followups.md) — Plan 1B+2 已完成(里程碑见 roadmap 文档)；记忆只留活 follow-up：claim new∩cur 对账、chancursor _order 跨机迁移、gc-on-Redis(进行中 scarlet-heron)、helpers 测试隔离、status.mjs 未端口化
- [配置作用域：请求 vs 会话 vs 插件](config-scope-request-vs-session-vs-plugin.md) — 按谁决定给配置分层：per-action→请求参数，per-session→会话属性，统一策略→插件选项(通用原则；本项目审计已迁 lock/reply spec §5)
- [完成即回审](review-on-completion.md) — 完成任何任务(含翻译/文案/改记忆这类看着简单的)都要派独立对抗 subagent 复审，别因"太简单"跳过；是 subagent-consensus 的无条件化版
