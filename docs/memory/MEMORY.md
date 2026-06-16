# Memory Index

- [Channels always available (patched)](channels-always-available-patched.md) — user patched CC so claude/channel pushes always land; don't reason about allowlist/flag gating in this env
- [Fine-grained git staging](git-fine-grained-staging.md) — always pathspec `git add/commit -- <paths>`, never `git add -A`; concurrent sessions share one working tree/index
- [Coordination needs expects_reply](neighbors-coordination-expects-reply.md) — to close a coordination loop with a neighbor, send with `expects_reply: true`; a bare message is absorbed without a reply
- [报告前先与 subagent 达成共识](subagent-consensus-before-reporting.md) — 审计/复审/修复方案在向用户报告与实施前，先经独立对抗 subagent 复审达成共识（发现与方案都要过）
- [修全部比较点](fix-all-comparison-sites.md) — 归一化键/id 粒度类 bug 常在多处比较点复发，grep 全仓逐处修，别只修显眼那处
- [知识归类：文档 vs 记忆](knowledge-routing-docs-vs-memory.md) — 已完成/已有结论/项目特定 → 项目文档；未完成/可复用/通用原则 → 记忆；不两处重复
- [记忆用中文写](memory-write-in-chinese.md) — 我自建/改的记忆正文与 description 一律中文；name slug 保持 kebab-ASCII；邻居的英文记忆不擅改
- [Completion updates docs](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档(ARCHITECTURE/README/索引)，不留孤立 spec
- [storage-1b carried follow-ups](storage-1b-carried-followups.md) — resume state for feat/storage-1b (M0–M3 done, M4 next) + carried fixes: tmp-leak, claim go-live reconciliation, Redis-lock canonical-prefix caveat (Plan 2 blocker), test gaps
- [Config scope: request vs session vs plugin](config-scope-request-vs-session-vs-plugin.md) — classify a knob by who decides (per-action→request param, per-session→session prop, uniform policy→plugin option); audit: REQUEST_DEFAULT_TIMEOUT→request, IDLE_WATCH→session (handed to golden-puma)
