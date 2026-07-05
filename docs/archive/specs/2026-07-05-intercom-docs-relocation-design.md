# 设计：把 intercom 文档从仓库根迁到 `plugins/intercom/`（仓库复用为 plugins 主基地）

> ⚠️ **已实现（2026-07-06）· 时点快照，仅供溯源。** 本设计已落地：intercom 文档簇（README/CHANGELOG/CONTRIBUTING/docs/）已 `git mv` 进 [`plugins/intercom/`](../../../plugins/intercom/)，仓库根改造为 monorepo/marketplace 面（新 [根 README](../../../README.md) / [根 CLAUDE](../../../CLAUDE.md) / [根 CONTRIBUTING](../../../CONTRIBUTING.md) + 新 [plugins/intercom/CLAUDE.md](../../../plugins/intercom/CLAUDE.md)）。**唯一差异：marketplace 改名的目标名不是本文写的 `xp-plugins`，而是 `xps-marketplace`**——落地时同伴已抢先把配置面（`marketplace.json`/`.claude/settings.json`）提交为 `xps-marketplace`（commit `dbd5c34`），本任务据用户裁决采用该名、只补同伴未连带改的文档/脚本面。当前现状以上述活文档为准；本文保留原始设计正文（含 `xp-plugins` 旧命名）不重写。

- 状态：**设计（待实施）** ~~待实施~~（**已实现，见上方 banner**）
- 日期：2026-07-05
- 范围：纯文档 / 元数据重组，**不动任何运行代码**

## 背景与目标

本仓库（`neighbors`）原本是单插件仓库（intercom，又名 neighbors），现已被物理重构为**多插件 monorepo**：代码在 [`plugins/intercom/`](../../../plugins/intercom/)、[`plugins/codex-subagent/`](../../../plugins/codex-subagent/)，[`.claude-plugin/marketplace.json`](../../../.claude-plugin/marketplace.json) 同时登记两个插件。用户已决定**全面复用本仓库作为「my claude plugins」的主基地**，不再只是 intercom 一个插件。

问题：**顶层文档没有跟随代码迁移**——根 `README.md`、`CHANGELOG.md`、`CONTRIBUTING.md`、`CLAUDE.md`、整个 `docs/`（除 `memory/`）仍是 intercom 专属，却盘踞在 monorepo 根，把整个仓库误表述成「intercom 项目」。要收敛到 [`plugins/codex-subagent/`](../../../plugins/codex-subagent/) 已示范的模式：**每个插件自包含**（自带 README/CHANGELOG/docs），根变成 marketplace / monorepo 层面的入口。

目标：把 intercom 专属文档就近迁到 `plugins/intercom/`，根改造成 monorepo 面，全程**外科手术式**移动——不碰同伴未提交的在途文件。

## 已定决策（用户确认）

1. **CLAUDE.md 拆分**：根 `CLAUDE.md` 保留并泛化为 **monorepo 全局纪律**（共享工作树 git 纪律、同伴协调、知识路由、活文档）；intercom 专属指针另立 `plugins/intercom/CLAUDE.md`。
2. **`docs/memory/` 留在根**：作为跨插件、每轮自动载入的经验库，不迁移。
3. **marketplace 改名**：`intercom-marketplace` → **`xp-plugins`**，**本次同一 pass 内完成**（用户确认）。注意这不是纯文档改名——它是**仓库级**改动：改 tracked 共享配置 `.claude/settings.json`（决定所有同伴的插件启用/加载），且**每个活跃会话须重新 `add`/register marketplace 为新名**（等同一次插件重装，参照 CHANGELOG 上次改名的升级须知）。故落地后须**广播告知同伴**重新注册。完整命中面见「marketplace 改名」节。
4. **CHANGELOG.md 迁入插件**：66KB 全是 intercom 演进史 → `plugins/intercom/CHANGELOG.md`。
5. **根补一份薄 monorepo `CONTRIBUTING.md`**（新写）：讲「如何在本 base 加一个插件」（目录约定、自包含规则、marketplace 登记、指向共享工作树纪律），补上 intercom 的 CONTRIBUTING 迁走后根缺失的贡献面（评审意见 MEDIUM，契合「base for all my plugins」目标）。

## 目标布局

```
neighbors/                            ← monorepo 根（plugins 主基地）
├── README.md                         ← 新写：marketplace 总览（列 intercom + codex-subagent，链入各自）
├── CLAUDE.md                         ← 保留+泛化：monorepo 全局纪律
├── CONTRIBUTING.md                   ← 新写薄 monorepo 版（intercom 那份迁入插件，见下）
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
2. **根 `CLAUDE.md`（泛化）**：标题由「intercom 项目工作纪律」→ monorepo 纪律。**保留**：共享工作树 git 铁律、同伴协调 loop、知识路由、活文档与归档纪律、`.claude/skills/` 指针。**移出** intercom 专属的架构/记忆指针（intro 里指向 `docs/ARCHITECTURE.md` 那句）到插件 CLAUDE。补一句「各插件自身架构/纪律见 `plugins/<name>/`」。**并须 annotate 的一点（评审 MEDIUM）**：`.claude/skills/` 里 `spec-plan-exec-workflow` 是通用的，但 `intercom-sweep`/`intercom-test-discipline` 是 intercom 专属；泛化后的根 CLAUDE 引用它们时要明确标注「intercom 专属、待后续归位插件」，避免 monorepo 面把插件专属 skill 伪装成仓库级。
3. **根 `CONTRIBUTING.md`（新写，薄）**：monorepo 贡献面——插件目录约定、自包含规则、marketplace 登记、指向根 `CLAUDE.md` 的共享工作树纪律；不重复 intercom 的开发细节（那份随 intercom 迁走）。
4. **`plugins/intercom/CLAUDE.md`（新写）**：intercom 专属指针——架构见 `docs/ARCHITECTURE.md`（插件内相对）、文档索引 `docs/README.md`、intercom 开发纪律 skill（`intercom-sweep` / `intercom-test-discipline`，现居仓库根 `.claude/skills/`）、回指根 `CLAUDE.md` 的全局纪律。

## marketplace 改名 + 安装文档更新（**仓库级，全命中面**）

评审确认 rename 的 blast radius 远超 intercom 文档簇。**tracked 且须改**（grep 实证）：

- `.claude-plugin/marketplace.json:2`：`"name": "intercom-marketplace"` → `"xp-plugins"`。
- **`.claude/settings.json`（tracked 共享配置，CRITICAL）**：3 个键——`:40` `extraKnownMarketplaces` 的 `"intercom-marketplace"` 注册键、`:33` `enabledPlugins` 的 `"intercom@intercom-marketplace"`、`:45` `pluginConfigs` 的 `"intercom@intercom-marketplace"`（带 STORAGE_BACKEND 等）。三处都改 `xp-plugins`，否则本仓所有同伴的插件加载/配置断裂。
- `scripts/reload-plugins.sh:8,10,11`：`marketplace update` / `plugin update` 的 `intercom-marketplace`、`intercom@intercom-marketplace` → 新名。
- `plugins/codex-subagent/README.md:43,46`：**兄弟插件**的安装/更新命令 `codex-subagent@intercom-marketplace` / `marketplace update intercom-marketplace` → 新名（此文件虽属「已自包含不动」的插件，但共享 marketplace 名，必须改）。
- **迁移后簇内** live 安装/门控命令：`plugins/intercom/README.md`（原 `README.md:12,27,61`，含 `--dangerously-load-development-channels plugin:intercom@intercom-marketplace` 门控标志）、`plugins/intercom/docs/ACCEPTANCE.md`（原 `:14`）、`plugins/intercom/docs/ARCHITECTURE.md`（原 `:168` 门控标志）。

**须保留不改（历史，archive-preservation）**：`CHANGELOG.md:213,219` 是记录**上一次改名**（`neighbors-marketplace`→`intercom-marketplace`）的历史叙述——按 `intercom-sweep`「live vs 历史」triage 与仓库归档纪律，**不重写**，改了反而篡改历史。

**untracked 同伴配置，flag 不改**：`claude-remote-3rd/.claude/settings.json:37,44,49` 也按旧名把 `/home/xp/src/neighbors` 注册为 `intercom-marketplace`——属 untracked 同伴 WIP（另一子项目的本地配置），本次**只登记提示其属主更新、不代改**。

## 跨边界链接修复面（迁移后必修）

用 `intercom-sweep` 纪律：全仓 grep 所有引用被迁文件的 md，逐 hit triage。已知面：

- **留根 → 指向被迁簇**（需改成 `plugins/intercom/docs/…` 或 `plugins/intercom/CHANGELOG.md`）：
  - `docs/memory/{completion-updates-docs, knowledge-routing-docs-vs-memory, multi-session-neighbors-coordination-loop, cc-plugin-runtime-deps}.md`
  - `docs/memory/storage-1b-carried-followups.md:11,12`（backtick 散文路径指向 `docs/archive/plans/2026-06-16-storage-abstraction-phase{2-redis,1b}-roadmap.md`）、`docs/memory/config-scope-request-vs-session-vs-plugin.md:20`（散文路径指向 `docs/archive/lock-reply-hook-unification.md`）——散文非链接、不 render-break，但成陈旧指针，按 `intercom-sweep` 一并 triage 更新。
  - `.claude/skills/intercom-sweep/SKILL.md`
  - 新根 `README.md`（指向 `plugins/intercom/README.md`）
- **簇内**（整体迁走后自然存活，评审 L1 已实证下列均落在新位置，抽查即可）：CONTRIBUTING → `README.md#版本与更新` / `docs/ARCHITECTURE.md` / `docs/archive/README.md`；docs/README 索引 → `../README.md` / `ARCHITECTURE.md` 等；docs/ARCHITECTURE、archive/** → `../CHANGELOG.md` / `../../CHANGELOG.md` / `../../../CHANGELOG.md` 均仍落 `plugins/intercom/CHANGELOG.md`。（注：CHANGELOG 内 `docs/memory/*.md` 仅为**散文冻结 glob**、非 markdown 链接，**不改**——修正原稿把它当链接的误判。）
- **插件内既有引用**：`plugins/intercom/skills/intercom-coordination/references/subagent-coexistence.md:3` 有真链接 `[docs/SUBAGENT.md](../../../../../docs/SUBAGENT.md)`（5 级 `../` 指仓库根 `docs/SUBAGENT.md`）；SUBAGENT.md 迁走后应改为 **`../../../docs/SUBAGENT.md`**（references→intercom-coordination→skills→intercom，再 `docs/`；**不是** `../docs/`）。同文件 `:33` 散文「见 docs/SUBAGENT.md §3」一并更新。其余 `references/*.md`、`plugins/intercom/commands/intercom.md` grep 确认后按各自深度改。

链接风格约定：跨文件 md 链接用**文件相对**路径（GitHub/VSCode 一致解析）；指向源码的路径沿用现状的**工作区根相对**写法（如 `plugins/intercom/lib/paths.mjs`，本次不改其风格）。

## 范围外 / 护栏（同伴在途，禁碰）

以下为**未提交的同伴 WIP（untracked）**，本任务**一律不移动、不改写、不 `git add`**：

- `docs/messages-examples.md`（intercom 文档，但在途）——逻辑上应入 `plugins/intercom/docs/`，留待其属主提交后另行归位；本次仅在新文档索引里**不**登记它（或标注「待归位」）。
- `docs/plans/**`（15 文件在途 plan）——留原地。其中若有链接指向被迁文件会失效，**只登记提示、不代改**（非本人文件）。
- `docs/memory/{syntax-check-not-await-import, wsl-windows-commit-exhaustion-crash}.md`（在途新记忆）——本就留根，不动。

其他明确不在本次范围：

- `.claude/skills/`（仓库会话级 skill，含 `intercom-sweep`/`intercom-test-discipline`/`spec-plan-exec-workflow`）：`intercom-*` 虽偏 intercom 开发，但作为仓库会话级纪律仍全局有用，**本次留原位**，仅在 CLAUDE 拆分里正确指引；是否搬入插件留作后续。
- `claude-remote-3rd/`、`exp/`、`refs/`、`tools/`、`scripts/`：各自独立世界，非 intercom 文档，不动。
- codex-subagent 深层文档：按其现状留在 `claude-remote-3rd/`（其源仓），本次不动。

## 共享工作树安全（多会话铁律）

- 全程 **pathspec 提交**：`git add -- <明确路径>` / `git commit -- <路径>`，**绝不** `git add -A/.`、`git commit -am`。提交前 `git diff --cached --name-status` 验暂存集只含本任务文件。
- `git mv` 只作用于点名的 tracked 文件；**绝不** `git clean/restore/reset --hard`。**命令级铁律**：迁 docs 时**绝不** `git mv docs/ …` 或对 `docs/` 目录整体操作——只 `git mv` 点名的 5 个 tracked 文件 + `docs/archive/` 子目录（已实证 archive 下无 untracked 子文件）；否则会拖走直属 `docs/` 的 untracked 同伴 WIP（`docs/plans/`、`docs/messages-examples.md`、`docs/memory/*`）。
- 每落一个逻辑阶段（如：迁移完成且链接修完、构建/校验绿）即 pathspec 提交，不堆 catch-all。
- marketplace 改名落地后**广播告知同伴**重新 `add`/register 为 `xp-plugins` 并新开会话（rename = 事实上的重装）。
- 本会话 intercom MCP `chat` 工具未接入，无法 `list/send` 协调；因此对 `docs/` 一律只碰 tracked 且非在途文件，untracked 同伴 WIP 严格避让（见上）。

## 验证

无运行代码改动，验证聚焦「链接不烂 + 结构自洽」：

1. `git mv` 后全仓 grep 旧路径（`docs/ARCHITECTURE`、`(CHANGELOG.md)` 裸根引用、`intercom-marketplace` 等）**在 live 引用中零残留**——**范围限 live**（安装/更新命令、活配置、当前文档）；**豁免**：`CHANGELOG.md`/archive 内的历史叙述、本设计文档自身、untracked 同伴配置（`claude-remote-3rd/.claude/settings.json`、`docs/plans/**`，仅登记）。
2. **机械式链接解析 pass（gate，非抽查）**：对迁移簇 + 被编辑的 memory/skill 文件，抽出所有 `](…)` 相对链接目标、对新树逐一 resolve 断言存在（小脚本或 `grep -oE`）——专抓「链接本身相对、但因所在文件位移了不同层级而 resolve 错」的 off-by-one。
3. `marketplace.json` 与两个 `plugin.json`、`.claude/settings.json` JSON 合法（`node -e` 或 `jq` parse）；`.claude/settings.json` 内 marketplace 名与 `marketplace.json` 一致。
4. `git log --follow` 抽验一个迁移文件确认历史随迁存活。
5. 根 README、根 CLAUDE、根 CONTRIBUTING、插件 CLAUDE 交叉指针闭环、无悬挂。
6. 产出「因迁移而失效、但属 untracked 同伴 WIP、未代改」的链接清单，交由属主处理。

## 活文档写回

- 迁移后更新新根 `README.md` 与 `plugins/intercom/docs/README.md`（索引）反映现状。
- 若本次决策（monorepo 化文档布局）值得沉淀，在 `docs/memory/knowledge-routing-docs-vs-memory.md` 或新记忆补一条「插件文档就近、根为 marketplace 面」的路由规则。
- 本设计文档实施完毕后，按仓库归档纪律移交 `plugins/intercom/docs/archive/`（或根 `docs/` 的归档区）并加现状注解。
