# 仓库级归档（跨支柱 / 仓库层面的时点快照）

本目录存放**仓库 / 跨支柱层面**已完成或被取代的设计快照（仅供溯源）。**各插件 / 子项目自己的设计归档在其自己目录内**（如 [`plugins/intercom/docs/archive/`](../../plugins/intercom/docs/archive/)、[`claude-remote-3rd/docs/`](../../claude-remote-3rd/docs/)）。

## 内容

- [`specs/2026-07-05-intercom-docs-relocation-design.md`](specs/2026-07-05-intercom-docs-relocation-design.md) —— **已实现（2026-07-06）**：把 intercom 专属文档从仓库根迁进 `plugins/intercom/`、根收敛为 monorepo/marketplace 面、marketplace 改名 `intercom-marketplace`→`xps-marketplace`。当前现状以根 [README](../../README.md) / [CLAUDE](../../CLAUDE.md) / [CONTRIBUTING](../../CONTRIBUTING.md) 为准（原设计写的目标名 `xp-plugins` 落地时改为同伴选定的 `xps-marketplace`，见文档头 banner）。
