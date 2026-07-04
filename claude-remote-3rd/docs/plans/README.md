# Plans / 计划

Historical implementation plans for `claude-remote-3rd`, executed as written and kept here as build records. They were moved in from the author's `~/.claude/plans/` scratch directory (their original opaque codenames are noted below). They predate the consolidation, so they reference the experiments' old paths — `exp/ccr` → `ingress`, `exp/remote-control` → `control`, `exp/managed-agents` → `sessions` — and are kept verbatim (substitute the new paths when reading); the authoritative current state lives in [`../../README.md`](../../README.md), [`../../CHANGELOG.md`](../../CHANGELOG.md), and each member's reports/findings.

`claude-remote-3rd` 的历史实现计划,按原样执行、作为构建记录留存于此。它们是从作者的 `~/.claude/plans/` 草稿目录挪入的(原始的无意义代号见下)。它们早于整合,故引用实验的旧路径——`exp/ccr` → `ingress`、`exp/remote-control` → `control`、`exp/managed-agents` → `sessions`——并按原文保留(阅读时自行替换为新路径);权威的当前状态见 [`../../README.md`](../../README.md)、[`../../CHANGELOG.md`](../../CHANGELOG.md) 及各成员的 reports/findings。

> **Authoring a kick-off prompt?** Use the annotated best-practice template at [`template-plan/kickoff-template.md`](template-plan/kickoff-template.md) — a two-layer skeleton (narrative context wrapping a self-sufficient paste-ready block) with placeholders + an author self-check whose #1 focus is verifying every pointer against ground truth (stale line numbers / broken relative links / un-landed commit echoes are the dominant failure mode).

> **写 kick-off 提示词?** 用 [`template-plan/kickoff-template.md`](template-plan/kickoff-template.md) 这份带注解的最佳实践模板——两层骨架(叙事上下文包裹一个自足的可粘贴块)+ 占位符 + 作者自检(头号焦点是逐条对 ground truth 核实每个指针:漂移的行号 / 断的相对链接 / 没落地的 commit 回显是主要失败模式)。

| Date | Plan | Scope | Original codename |
|---|---|---|---|
| 2026-06-25 | [`2026-06-25-ingress-modularization.md`](2026-06-25-ingress-modularization.md) | Refactor the 3rd CCR (now `ingress`) into a modular standalone workspace + an autonomous orchestration driver. | `soft-spinning-elephant` |
| 2026-06-26 | [`2026-06-26-promote-into-claude-remote-3rd.md`](2026-06-26-promote-into-claude-remote-3rd.md) | Promote the three experiments (`ingress`/`control`/`sessions`) into the one in-repo `claude-remote-3rd/` project, with `control` consuming `ingress` in-process. | `partitioned-humming-brooks` |
| 2026-07-04 | [`2026-07-04-codex-broker.md`](2026-07-04-codex-broker.md) | Build the external `codex-broker/` member: drive Codex as a subagent with bidirectional SendMessage over `codex app-server` (three orthogonal axes; intercom-Redis first bus adapter). Completed + billed-E2E verified; see [ADR-027](../decisions/2026-07-04-codex-broker-transport.md). | `agile-brewing-whale` |
| 2026-07-04 | [`2026-07-04-codex-mcp-face-kickoff.md`](2026-07-04-codex-mcp-face-kickoff.md) | **Kick-off (NOT yet executed)** for a new session to implement codex-broker's MCP-server face — a Claude session's private, task-scoped, steerable codex subagent — off the Draft spec [`../specs/2026-07-04-codex-mcp-subagent-face.md`](../specs/2026-07-04-codex-mcp-subagent-face.md). Paste-ready prompt + locked/open decisions + invariants. | — |
