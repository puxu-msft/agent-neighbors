# 设计：把 intercom 文档从仓库根迁到 `plugins/intercom/`（仓库复用为 plugins 主基地）

- 状态：**设计（待实施）**
- 日期：2026-07-05
- 范围：纯文档 / 元数据重组，**不动任何运行代码**

## 背景与目标

本仓库（`neighbors`）原本是单插件仓库（intercom，又名 neighbors），现已被物理重构为**多插件 monorepo**：代码在 [`plugins/intercom/`](../../../plugins/intercom/)、[`plugins/codex-subagent/`](../../../plugins/codex-subagent/)，[`.claude-plugin/marketplace.json`](../../../.claude-plugin/marketplace.json) 同时登记两个插件。用户已决定**全面复用本仓库作为「my claude plugins」的主基地**，不再只是 intercom 一个插件。

问题：**顶层文档没有跟随代码迁移**——根 `README.md`、`CHANGELOG.md`、`CONTRIBUTING.md`、`CLAUDE.md`、整个 `docs/`（除 `memory/`）仍是 intercom 专属，却盘踞在 monorepo 根，把整个仓库误表述成「intercom 项目」。要收敛到 [`plugins/codex-subagent/`](../../../plugins/codex-subagent/) 已示范的模式：**每个插件自包含**（自带 README/CHANGELOG/docs），根变成 marketplace / monorepo 层面的入口。

目标：把 intercom 专属文档就近迁到 `plugins/intercom/`，根改造成 monorepo 面，全程**外科手术式**移动——不碰同伴未提交的在途文件。

## 已定决策（用户确认）

1. **CLAUDE.md 拆分**：根 `CLAUDE.md` 保留并泛化为 **monorepo 全局纪律**（共享工作树 git 纪律、同伴协调、知识路由、活文档）；intercom 专属指针另立 `plugins/intercom/CLAUDE.md`。
2. **`docs/memory/` 留在根**：作为跨插件、每轮自动载入的经验库，不迁移。
3. **marketplace 改名**：`intercom-marketplace` → **`xp-plugins`**（安装命令随之更新）。
4. **CHANGELOG.md 迁入插件**：66KB 全是 intercom 演进史 → `plugins/intercom/CHANGELOG.md`。

## 目标布局

```
neighbors/                            ← monorepo 根（plugins 主基地）
├── README.md                         ← 新写：marketplace 总览（列 intercom + codex-subagent，链入各自）
├── CLAUDE.md                         ← 保留+泛化：monorepo 全局纪律
├── CONTRIBUTING.md                   ← 迁走（见下）
├── docs/
│   ├── memory/                       ← 留在根（monorepo 全局，自动载入）
│   └── superpowers/specs/            ← 本设计文档所在
├── .claude/skills/                   ← 留在根（仓库会话级纪律 skill，暂不动，见「范围外」）
├── .claude-plugin/marketplace.json   ← 改名 "intercom-marketplace" → "xp-plugins"
└── plugins/
    ├── intercom/
    │   ├── README.md                 ← 由根 README.md 迁入
    │   ├── CHANGELOG.md              ← 由根迁入
    │   ├── CONTRIBUTING.md           ← 由根迁入
    │   ├── CLAUDE.md                 ← 新写：intercom 专属指针
    │   └── docs/                     ← 迁入：ARCHITECTURE / ACCEPTANCE / SUBAGENT / README(索引) / redis-backend-config / archive/
    └── codex-subagent/               ← 已自包含，不动
```

## 精确迁移集（仅限 tracked、非在途的 intercom 文件）

**`git mv`（保留历史）：**

| 源 | 目标 |
|---|---|
| `README.md` | `plugins/intercom/README.md` |
| `CHANGELOG.md` | `plugins/intercom/CHANGELOG.md` |
| `CONTRIBUTING.md` | `plugins/intercom/CONTRIBUTING.md` |
| `docs/ARCHITECTURE.md` | `plugins/intercom/docs/ARCHITECTURE.md` |
| `docs/ACCEPTANCE.md` | `plugins/intercom/docs/ACCEPTANCE.md` |
| `docs/SUBAGENT.md` | `plugins/intercom/docs/SUBAGENT.md` |
| `docs/README.md`（文档索引） | `plugins/intercom/docs/README.md` |
| `docs/redis-backend-config.md` | `plugins/intercom/docs/redis-backend-config.md` |
| `docs/archive/**`（40 文件） | `plugins/intercom/docs/archive/**` |

整个 intercom 文档簇（README + CHANGELOG + CONTRIBUTING + docs/）**整体一起迁**，故簇内相对链接大多存活，只需修跨边界链接。

## 新写 / 改写文件

1. **根 `README.md`（新写）**：monorepo / marketplace 总览。列出两个插件（名 + 一句话 + 链入各自 README），装法（`/plugin marketplace add <repo>` → `/plugin install <plugin>@xp-plugins`），指向 `CLAUDE.md`（协作纪律）与 `docs/memory/`。
2. **根 `CLAUDE.md`（泛化）**：标题由「intercom 项目工作纪律」→ monorepo 纪律。**保留**：共享工作树 git 铁律、同伴协调 loop、知识路由、活文档与归档纪律、`.claude/skills/` 指针。**移出** intercom 专属的架构/记忆指针（intro 里指向 `docs/ARCHITECTURE.md` 那句）到插件 CLAUDE。补一句「各插件自身架构/纪律见 `plugins/<name>/`」。
3. **`plugins/intercom/CLAUDE.md`（新写）**：intercom 专属指针——架构见 `docs/ARCHITECTURE.md`（插件内相对）、文档索引 `docs/README.md`、intercom 开发纪律 skill（`intercom-sweep` / `intercom-test-discipline`，现居仓库根 `.claude/skills/`）、回指根 `CLAUDE.md` 的全局纪律。

## marketplace 改名 + 安装文档更新

- `.claude-plugin/marketplace.json`：`"name": "intercom-marketplace"` → `"xp-plugins"`。
- 全仓 grep `intercom-marketplace`，更新安装命令（`/plugin install intercom@xp-plugins`、`/plugin marketplace update xp-plugins`）。已知出现处：迁移后的 `plugins/intercom/README.md`（安装/更新段）。逐 hit triage，勿漏 CHANGELOG/CONTRIBUTING 内引用。

## 跨边界链接修复面（迁移后必修）

用 `intercom-sweep` 纪律：全仓 grep 所有引用被迁文件的 md，逐 hit triage。已知面：

- **留根 → 指向被迁簇**（需改成 `plugins/intercom/docs/…` 或 `plugins/intercom/CHANGELOG.md`）：
  - `docs/memory/{completion-updates-docs, knowledge-routing-docs-vs-memory, multi-session-neighbors-coordination-loop, cc-plugin-runtime-deps}.md`
  - `.claude/skills/intercom-sweep/SKILL.md`
  - 新根 `README.md`（指向 `plugins/intercom/README.md`）
- **被迁簇 → 指向留根**（`docs/memory/`）：
  - `CHANGELOG.md`（唯一命中）：迁入 `plugins/intercom/` 后其 `docs/memory/…` 链接需改为 `../../docs/memory/…`。
- **簇内**（整体迁走后自然存活，抽查即可）：CONTRIBUTING → `README.md#版本与更新` / `docs/ARCHITECTURE.md` / `docs/archive/README.md`；docs/README 索引 → `../README.md` / `ARCHITECTURE.md` 等；docs/ARCHITECTURE → `../CHANGELOG.md`。
- **插件内既有引用**：`plugins/intercom/skills/intercom-coordination/references/*.md`、`plugins/intercom/commands/intercom.md` 等若引用根 `docs/…`，迁移后改指 `../docs/…`（grep 确认）。

链接风格约定：跨文件 md 链接用**文件相对**路径（GitHub/VSCode 一致解析）；指向源码的路径沿用现状的**工作区根相对**写法（如 `plugins/intercom/lib/paths.mjs`，本次不改其风格）。

## 范围外 / 护栏（同伴在途，禁碰）

以下为**未提交的同伴 WIP（untracked）**，本任务**一律不移动、不改写、不 `git add`**：

- `docs/messages-examples.md`（intercom 文档，但在途）——逻辑上应入 `plugins/intercom/docs/`，留待其属主提交后另行归位；本次仅在新文档索引里**不**登记它（或标注「待归位」）。
- `docs/plans/**`（18 文件在途 plan）——留原地。其中若有链接指向被迁文件会失效，**只登记提示、不代改**（非本人文件）。
- `docs/memory/{syntax-check-not-await-import, wsl-windows-commit-exhaustion-crash}.md`（在途新记忆）——本就留根，不动。

其他明确不在本次范围：

- `.claude/skills/`（仓库会话级 skill，含 `intercom-sweep`/`intercom-test-discipline`/`spec-plan-exec-workflow`）：`intercom-*` 虽偏 intercom 开发，但作为仓库会话级纪律仍全局有用，**本次留原位**，仅在 CLAUDE 拆分里正确指引；是否搬入插件留作后续。
- `claude-remote-3rd/`、`exp/`、`refs/`、`tools/`、`scripts/`：各自独立世界，非 intercom 文档，不动。
- codex-subagent 深层文档：按其现状留在 `claude-remote-3rd/`（其源仓），本次不动。

## 共享工作树安全（多会话铁律）

- 全程 **pathspec 提交**：`git add -- <明确路径>` / `git commit -- <路径>`，**绝不** `git add -A/.`、`git commit -am`。提交前 `git diff --cached --name-status` 验暂存集只含本任务文件。
- `git mv` 只作用于点名的 tracked 文件；**绝不** `git clean/restore/reset --hard`。
- 每落一个逻辑阶段（如：迁移完成且链接修完、构建/校验绿）即 pathspec 提交，不堆 catch-all。
- 本会话 intercom MCP `chat` 工具未接入，无法 `list/send` 协调；因此对 `docs/` 一律只碰 tracked 且非在途文件，untracked 同伴 WIP 严格避让（见上）。

## 验证

无运行代码改动，验证聚焦「链接不烂 + 结构自洽」：

1. `git mv` 后全仓 grep 旧路径（`docs/ARCHITECTURE`、`(CHANGELOG.md)` 裸根引用、`intercom-marketplace` 等）**零残留**（在途 `docs/plans/**` 除外，仅登记）。
2. 抽查迁移后关键链接实际可达（README→docs、docs 索引→各文档、CONTRIBUTING→archive）。
3. `marketplace.json` 与两个 `plugin.json` JSON 合法（`node -e` 或 `jq` parse）。
4. 根 README、根 CLAUDE、插件 CLAUDE 三者交叉指针闭环、无悬挂。

## 活文档写回

- 迁移后更新新根 `README.md` 与 `plugins/intercom/docs/README.md`（索引）反映现状。
- 若本次决策（monorepo 化文档布局）值得沉淀，在 `docs/memory/knowledge-routing-docs-vs-memory.md` 或新记忆补一条「插件文档就近、根为 marketplace 面」的路由规则。
- 本设计文档实施完毕后，按仓库归档纪律移交 `plugins/intercom/docs/archive/`（或根 `docs/` 的归档区）并加现状注解。
