# Plans / 计划

Historical implementation plans for `claude-remote-3rd`, executed as written and kept here as build records. They were moved in from the author's `~/.claude/plans/` scratch directory (their original opaque codenames are noted below). They predate the consolidation, so they reference the experiments' old paths — `exp/ccr` → `ingress`, `exp/remote-control` → `control`, `exp/managed-agents` → `sessions` — and are kept verbatim (substitute the new paths when reading); the authoritative current state lives in [`../../README.md`](../../README.md), [`../../CHANGELOG.md`](../../CHANGELOG.md), and each member's reports/findings.

`claude-remote-3rd` 的历史实现计划,按原样执行、作为构建记录留存于此。它们是从作者的 `~/.claude/plans/` 草稿目录挪入的(原始的无意义代号见下)。它们早于整合,故引用实验的旧路径——`exp/ccr` → `ingress`、`exp/remote-control` → `control`、`exp/managed-agents` → `sessions`——并按原文保留(阅读时自行替换为新路径);权威的当前状态见 [`../../README.md`](../../README.md)、[`../../CHANGELOG.md`](../../CHANGELOG.md) 及各成员的 reports/findings。

| Date | Plan | Scope | Original codename |
|---|---|---|---|
| 2026-06-25 | [`2026-06-25-ingress-modularization.md`](2026-06-25-ingress-modularization.md) | Refactor the 3rd CCR (now `ingress`) into a modular standalone workspace + an autonomous orchestration driver. | `soft-spinning-elephant` |
| 2026-06-26 | [`2026-06-26-promote-into-claude-remote-3rd.md`](2026-06-26-promote-into-claude-remote-3rd.md) | Promote the three experiments (`ingress`/`control`/`sessions`) into the one in-repo `claude-remote-3rd/` project, with `control` consuming `ingress` in-process. | `partitioned-humming-brooks` |
| 2026-07-04 | [`2026-07-04-codex-broker.md`](2026-07-04-codex-broker.md) | Build the external `codex-broker/` member: drive Codex as a subagent with bidirectional SendMessage over `codex app-server` (three orthogonal axes; intercom-Redis first bus adapter). Completed + billed-E2E verified; see [ADR-027](../decisions/2026-07-04-codex-broker-transport.md). | `agile-brewing-whale` |
