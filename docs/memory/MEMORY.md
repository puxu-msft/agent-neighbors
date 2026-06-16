# Memory Index

- [Fine-grained git staging](git-fine-grained-staging.md) — always pathspec `git add/commit -- <paths>`, never `git add -A`; concurrent sessions share one working tree/index
- [Coordination needs expects_reply](neighbors-coordination-expects-reply.md) — to close a coordination loop with a neighbor, send with `expects_reply: true`; a bare message is absorbed without a reply
- [Lock/reply 重设计待办与归属](neighbors-lock-reply-redesign-pending.md) — golden-puma 主导的 lock/reply 重设计暂缓等 storage 重构合回；#3(watcher-run 悬空引用)/#4(send 回执 id 格式)/A4(reminder 冗余) 仍待做，改前须三方协调
- [Subagent consensus before reporting](subagent-consensus-before-reporting.md) — reach consensus with an independent adversarial subagent review of BOTH findings and fix design before reporting/implementing
- [Fix all comparison sites](fix-all-comparison-sites.md) — a normalized-key/id-granularity bug usually recurs at multiple comparison sites; grep and fix every one, not just the obvious
- [Knowledge routing: docs vs memory](knowledge-routing-docs-vs-memory.md) — completed/concluded/project-specific → project docs; unfinished/reusable/general principles → memory; never both
