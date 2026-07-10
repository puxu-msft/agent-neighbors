# Decisions / 决策记录(仓库级 · Repo-level)

本目录是 **monorepo 仓库级、跨支柱**架构决策(ADR)的专属之家——影响多个插件或跨越三支柱(plugin marketplace + Claude 机制探索 + 私有云子项目)的**显式设计决策**。

Repo-level, cross-pillar ADRs live here — explicit design decisions that affect multiple plugins or span the repo's pillars.

**与子项目 ADR 区分 / Distinction from sub-project ADRs:** `claude-remote-3rd/docs/decisions/` 有它自己的 `ADR-0NN` 序列(该私有云子项目内部决策)。本仓库级目录**独立编号从 `0001` 起**(`NNNN-<topic>.md`),作用域是**整个 monorepo**,不与子项目序列混号。

每条 ADR 的**稳定 vs 反复**是一等审核信号:反复被修订标记不稳定设计区,站得住的是可信地基。ADR 几乎仅随用户决策产生/改变,修订须经用户明确同意。

## Records / 记录

- [`0001-channel-push-reliability.md`](0001-channel-push-reliability.md) — **channel push 是可靠主通道**:`notifications/claude/channel` 在内联直驱 + patched + 已连接下确定性送达;绝不基于「channel 会丢」设计护栏,可靠性由用户 patch 承担。影响 intercom / codex-subagent 及一切 channel-push 特性。/ Channel push is a reliable primary channel; never design guardrails around it dropping messages.
