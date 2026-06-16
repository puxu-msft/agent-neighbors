# Memory Index

- [Channels always available (patched)](channels-always-available-patched.md) — user patched CC so claude/channel pushes always land; don't reason about allowlist/flag gating in this env
- [Fine-grained git staging](git-fine-grained-staging.md) — always pathspec `git add/commit -- <paths>`, never `git add -A`; concurrent sessions share one working tree/index
- [Coordination needs expects_reply](neighbors-coordination-expects-reply.md) — to close a coordination loop with a neighbor, send with `expects_reply: true`; a bare message is absorbed without a reply
- [Subagent consensus before reporting](subagent-consensus-before-reporting.md) — reach consensus with an independent adversarial subagent review of BOTH findings and fix design before reporting/implementing
- [Fix all comparison sites](fix-all-comparison-sites.md) — a normalized-key/id-granularity bug usually recurs at multiple comparison sites; grep and fix every one, not just the obvious
- [Knowledge routing: docs vs memory](knowledge-routing-docs-vs-memory.md) — completed/concluded/project-specific → project docs; unfinished/reusable/general principles → memory; never both
- [Completion updates docs](completion-updates-docs.md) — 任务完成时不只删过时 pending 记忆，还要把完成的机制更新进常驻活文档(ARCHITECTURE/README/索引)，不留孤立 spec
- [storage-1b carried follow-ups](storage-1b-carried-followups.md) — resume state for feat/storage-1b (M0–M3 done, M4 next) + carried fixes: tmp-leak, claim go-live reconciliation, Redis-lock canonical-prefix caveat (Plan 2 blocker), test gaps
- [Config scope: request vs session vs plugin](config-scope-request-vs-session-vs-plugin.md) — classify a knob by who decides (per-action→request param, per-session→session prop, uniform policy→plugin option); audit: REQUEST_DEFAULT_TIMEOUT→request, IDLE_WATCH→session (handed to golden-puma)
