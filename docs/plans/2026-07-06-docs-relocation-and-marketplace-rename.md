# 计划：落地 intercom 文档迁移 + marketplace 改名（含 CHANGELOG 迁入插件）

> **【现状注解 · 2026-07-10】历史实施计划，已落地。** 本计划已于 2026-07-06 前后执行完毕（intercom 文档迁入 `plugins/intercom/`、marketplace 定名 `xps-marketplace`）。其把根「收敛为 marketplace/monorepo 面」的定位，**此后已被进一步拓宽**：仓库现定位为**三支柱**——① 插件 marketplace、② Claude 机制探索（`exp/`/`tools/`/`refs/`）、③ 私有云子项目（`claude-remote-3rd/`）。故正文中「根收敛为 marketplace 面」「整个仓库=my claude plugins 主基地」等表述已非当前权威。**当前定位以根 [README](../../README.md) / [CLAUDE](../../CLAUDE.md) / [CONTRIBUTING](../../CONTRIBUTING.md) 为准。** 正文保留原样，供溯源「当时怎么想的」。

## Context（为什么做这个）

本仓库（`neighbors`）已从单插件仓库物理重构为**多插件 monorepo**：代码在 `plugins/intercom/`、`plugins/codex-subagent/`，`marketplace.json` 登记两个插件。但**顶层文档没跟随代码迁移**——根 `README.md`/`CHANGELOG.md`/`CONTRIBUTING.md`/`CLAUDE.md`/整个 `docs/`（除 `memory/`）仍是 intercom 专属，却盘踞 monorepo 根，把整个仓库误表述成「intercom 项目」。用户已决定全面复用本仓库作为「my claude plugins」主基地。

用户本轮决策：
- **CHANGELOG**：根那份 66KB **100% 是 intercom 演进史、零 codex 内容** → 迁入 `plugins/intercom/CHANGELOG.md`；**codex-subagent 不新建独立 CHANGELOG**，继续由其 `ROADMAP.md`「已交付」段承担变更记录（record-not-adopted：新建会得到贫血且与 ROADMAP 重复的文件，违「每份内容只一个面定居」）。
- **范围**：顺带执行**完整** relocation spec（`docs/superpowers/specs/2026-07-05-intercom-docs-relocation-design.md`，用户此前已确认其全部决策）。
- **marketplace 改名（撞车后修订 + 实时演进）**：spec 原写 `→xp-plugins`，对抗复审（B1）查出 `marketplace.json` 是同伴 dirty WIP 已改 `xps-marketplace`；**闭环复审期间同伴完成并提交了改名的配置面**（commit `dbd5c34`）——`marketplace.json` 与 `.claude/settings.json` 现均已提交、clean、统一为 `xps-marketplace`。用户裁决：采用 `xps-marketplace`。故本任务**这两个共享配置文件完全不碰**（同伴已改完提交）；只需补改同伴**未连带改**的、仍是 `intercom-marketplace` 的**文档/脚本面**（全部 tracked-clean、无撞车）：`scripts/reload-plugins.sh`、`plugins/codex-subagent/README.md`、迁移后簇内 `README.md`/`ACCEPTANCE.md`/`ARCHITECTURE.md`。

预期结果：每个插件自包含（自带 README/CHANGELOG/docs），根收敛为 marketplace/monorepo 面；全仓 live 链接不烂、marketplace 名一致、同伴共享配置正确。

## 核心约束（多会话共享工作树 + 本会话无法 chat 协调）

- 本会话**未接入 intercom `chat` MCP 工具**，无法 `list/send/lock` 协调同伴 → 只碰 **tracked 且非在途**文件，untracked 同伴 WIP 一律避让。
- 全程 **pathspec**：`git add -- <点名路径>` / `git commit -- <路径>`，**绝不** `git add -A`/`-am`；每次提交前 `git diff --cached --name-status` 验暂存集只含本任务文件。
- **绝不** `git clean`/`restore`/`reset --hard`；**绝不** `git mv docs/`（会拖走 `docs/plans/`、`docs/messages-examples.md`、untracked memory 等同伴 WIP）——只 `git mv` 点名的 tracked 文件 + `docs/archive/` 子目录（已核实 archive 下无 untracked 子文件）。
- 已知须避让的 untracked/dirty 同伴 WIP（对抗复审核实 + 实时复核）：`docs/memory/review-on-completion.md`(dirty)、`docs/messages-examples.md`、`docs/plans/**`、若干 `??` 新 memory、`plugins/codex-subagent/REVIEW.md`、`plugins/intercom/lib/messages_zh.mjs`、`plugins/intercom/scripts/gen_example_messages.mjs`、`claude-remote-3rd/**`(另一子项目同伴在做 ma-native，正交)。执行时每个待改文件先 `git status --short <f>` 复核（工作树状态随同伴实时变化——本会话已亲历 `marketplace.json`/`settings.json` 从 dirty→被同伴提交转 clean）。
- **改名配置面已由同伴提交（复核确认）**：`.claude-plugin/marketplace.json` + `.claude/settings.json` 现均 tracked-clean、值为 `xps-marketplace`（commit `dbd5c34`）→ **本任务绝不碰这两个**。relocation 主体文件（`README.md`/`CLAUDE.md`/`CONTRIBUTING.md`/顶层 `docs/`/`scripts/reload-plugins.sh`/`plugins/codex-subagent/README.md`）均 tracked-clean、可安全操作。

## 阶段（每阶段独立落绿即 pathspec 提交）

### Phase 1 — `git mv` 迁移 intercom 文档簇（保历史）
`git mv` 下列 tracked 文件（8 个顶层 + `docs/archive/` 40 文件整体）：

| 源 | 目标 |
|---|---|
| `README.md` | `plugins/intercom/README.md` |
| `CHANGELOG.md` | `plugins/intercom/CHANGELOG.md` |
| `CONTRIBUTING.md` | `plugins/intercom/CONTRIBUTING.md` |
| `docs/ARCHITECTURE.md` | `plugins/intercom/docs/ARCHITECTURE.md` |
| `docs/ACCEPTANCE.md` | `plugins/intercom/docs/ACCEPTANCE.md` |
| `docs/SUBAGENT.md` | `plugins/intercom/docs/SUBAGENT.md` |
| `docs/README.md` | `plugins/intercom/docs/README.md` |
| `docs/redis-backend-config.md` | `plugins/intercom/docs/redis-backend-config.md` |
| `docs/archive/`（子目录，`git mv docs/archive plugins/intercom/docs/archive`） | `plugins/intercom/docs/archive/` |

整簇一起迁 → 簇内相对链接大多存活（Phase 4 抽验）。提交：`refactor(docs): relocate intercom docs into plugins/intercom/`。

### Phase 2 — 根新写/改写 monorepo 面 + 插件 CLAUDE
- **根 `README.md`（新写）**：marketplace 总览。列 intercom + codex-subagent（名 + 一句话 + 链入各自 `plugins/<name>/README.md`）；装法 `/plugin marketplace add <repo>` → `/plugin install <plugin>@xps-marketplace`；指向根 `CLAUDE.md`（协作纪律）+ `docs/memory/`。
- **根 `CLAUDE.md`（原地泛化）**：标题「intercom 项目工作纪律」→ monorepo 纪律。**保留**共享工作树 git 铁律、同伴协调 loop、知识路由、活文档+归档纪律、`.claude/skills/` 指针。**移出** intercom 专属指针（intro `:3` 指向 `docs/ARCHITECTURE.md`/`docs/memory/MEMORY.md` 那句）到插件 CLAUDE；补「各插件自身架构/纪律见 `plugins/<name>/`」。**M3（复审）**：保留的活文档纪律段 `:29` 硬编码 `[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)` 迁移后会断 → 一并泛化为「受影响插件的活文档（如 `plugins/<name>/docs/`）」，勿留裸根链接（同段 `[docs/memory/completion-updates-docs.md]` 因 memory 留根反而存活、保留）。**annotate**（评审 MEDIUM）：`.claude/skills/` 里 `spec-plan-exec-workflow` 通用，但 `intercom-sweep`/`intercom-test-discipline` 是 intercom 专属 → 明标「intercom 专属、待后续归位插件」。
- **根 `CONTRIBUTING.md`（新写，薄）**：monorepo 贡献面——插件目录约定、自包含规则、marketplace 登记、指向根 `CLAUDE.md` 共享工作树纪律；不重复 intercom 开发细节（那份随簇迁走）。
- **`plugins/intercom/CLAUDE.md`（新写）**：intercom 专属指针——架构 `docs/ARCHITECTURE.md`（插件内相对）、文档索引 `docs/README.md`、开发纪律 skill（`intercom-sweep`/`intercom-test-discipline`，现居仓库根 `.claude/skills/`）、回指根 `CLAUDE.md` 全局纪律。

提交：`docs: reshape repo root into monorepo/marketplace face`。

### Phase 3 — 补齐 marketplace 改名的文档/脚本面 `intercom-marketplace`→`xps-marketplace`（配置面同伴已提交）
**绝不碰** `.claude-plugin/marketplace.json` + `.claude/settings.json`（同伴已提交为 `xps-marketplace`，commit `dbd5c34`）。只改同伴未连带改、仍是 `intercom-marketplace` 的文档/脚本面（全 tracked-clean，grep 实证，逐处）：
- `scripts/reload-plugins.sh:8(注释)/10/11`（`:4-5` 更老的 `neighbors-marketplace` 死注释顺手清理，L7）。
- `plugins/codex-subagent/README.md:43/46`（兄弟插件共享 marketplace 名；tracked-clean）。
- 迁移后簇内 live 命令：`plugins/intercom/README.md`（原 `:12/27/61`，`:61` 含门控标志 `plugin:intercom@intercom-marketplace`）、`plugins/intercom/docs/ACCEPTANCE.md`（原 `:14`）、`plugins/intercom/docs/ARCHITECTURE.md`（原 `:168` 门控标志）。

**不改（历史/豁免）**：`plugins/intercom/CHANGELOG.md`（原 `:213/219` 记录上一次改名的历史叙述）、`docs/archive/**`、本 spec。（注：`claude-remote-3rd/.claude/settings.json` 的 marketplace 名已由同伴在 `dbd5c34` 一并改为 `xps-marketplace`、tracked-clean、零残留——无需任何动作。）

提交：`chore: rename remaining intercom-marketplace refs -> xps-marketplace`。暂存集只含上述 clean 文档/脚本文件。

### Phase 4 — 跨边界链接修复（intercom-sweep 纪律：全仓 grep 逐 hit triage）
- **留根 → 指被迁簇的 markdown 链接**（改成 `plugins/intercom/…`）：
  - 根 `README.md`（Phase 2 已新写，确认指 `plugins/intercom/README.md`）。
  - `.claude/skills/intercom-sweep/SKILL.md`（`docs/ARCHITECTURE.md` 文档表引用等）。
  - `docs/memory/*.md` 里**确有** `docs/…` 路径/链接的：`multi-session-neighbors-coordination-loop.md:18`、`cc-plugin-runtime-deps.md`、`storage-1b-carried-followups.md:11-12`、`config-scope-request-vs-session-vs-plugin.md:20`——**逐个先 `git status --short` 甄别**：tracked-clean 才改；untracked/dirty（如 `review-on-completion.md`）**只登记、不代改**。
    - **L6（复审已验）**：`completion-updates-docs.md`、`bun-native-redis-client.md` 只含裸词 `ARCHITECTURE.md`/章节名散文、**无** `docs/` 路径或链接 → triage 到头零改动，**不列入必改**（避免空跑当成漏做）。
  - **M5（复审）**：`docs/memory/knowledge-routing-docs-vs-memory.md:15`「本仓库的事实归 `docs/ARCHITECTURE.md`……」是**留根、每轮自动载入的全局路由规则**，monorepo 下「哪个插件的 ARCHITECTURE」语义已模糊 → **语义重写**（本仓库事实归各插件 `plugins/<name>/docs/`，跨插件全局归根 `docs/memory`），**非机械换路径**；与 Phase 6 往同文件加「插件文档就近」规则合并成一次改写。
- **H2（复审）：`claude-remote-3rd/` 里 tracked-clean 的跨子项目入站链接**（迁移后 `../../../docs/{SUBAGENT,ARCHITECTURE}.md` 会断）——按「只碰 tracked 非在途」规则它们 clean、**允许修**，改为 `../../../plugins/intercom/docs/{SUBAGENT,ARCHITECTURE}.md`（已核实 resolve 正确）：
  - `claude-remote-3rd/docs/specs/2026-07-04-codex-mcp-subagent-face.md:23/185/186`
  - `claude-remote-3rd/docs/todo/redis-session-lifecycle.md:67`、`claude-remote-3rd/docs/todo/README.md:30`
  - 属另一子项目属主域，**改后须在收尾清单登记提示其属主**（避免 intercom-sweep「全仓」纪律在此留洞，同时尊重跨子项目边界）。
- **簇内**（整迁后自然存活，抽验）：`plugins/intercom/CONTRIBUTING.md`→`README.md#版本与更新`/`docs/ARCHITECTURE.md`/`docs/archive/README.md`；`docs/README.md` 索引→`../README.md`/`ARCHITECTURE.md`（复审已实证存活）；`docs/ARCHITECTURE.md`/`archive/**`→`../CHANGELOG.md` 等仍落 `plugins/intercom/CHANGELOG.md`。
- **插件内既有引用**（层级位移，防 off-by-one，复审已实证）：`plugins/intercom/skills/intercom-coordination/references/subagent-coexistence.md:3` 真链接 `[docs/SUBAGENT.md](../../../../../docs/SUBAGENT.md)`（5 级 `../` 指旧仓库根）→ 改 **`../../../docs/SUBAGENT.md`**（3 级；已 resolve 验证落 `plugins/intercom/docs/SUBAGENT.md`）；`:33` 散文一并更新。其余 `references/*.md`、`commands/intercom.md`（复审确认无被迁 docs 引用、零改动）grep 确认后按各自深度改。
- **内容陈旧点**（M4 复审升级）：`plugins/intercom/docs/ARCHITECTURE.md:30` 是整句布局散文——「仓库根主要保留 marketplace 壳、`docs/`、`.github/`、`CHANGELOG.md`、根 `scripts/`……」。迁移后**不止 CHANGELOG 失真**：根 `docs/` 不再是 intercom 文档（只剩 memory/superpowers）、CHANGELOG 已不在根、README 也迁走 → **整句外科重写**为「插件自包含（README/CHANGELOG/docs 均在 `plugins/intercom/` 内）；仓库根为 marketplace/monorepo 面（`.claude-plugin/`、根 `docs/memory`、`.github/`、根 `scripts/`）」，非只替换 CHANGELOG 一词。

链接风格：跨文件 md 链接用**文件相对**路径；指向源码的裸路径沿用现状**工作区根相对**写法（`plugins/intercom/lib/…`，不改风格）。提交：`fix(docs): repair cross-boundary links after relocation`。

### Phase 5 — 验证 + 独立对抗复审闭环 + 全仓收尾
1. 全仓 grep 旧路径在 **live 引用**中零残留（`docs/ARCHITECTURE`、裸 `(CHANGELOG.md)` 根引用、`intercom-marketplace`）——豁免历史叙述/本 spec/untracked 同伴配置。
2. **机械式链接 resolve pass（gate）**：对迁移簇 + 被编辑的 memory/skill/references，抽出所有 `](相对路径)` 目标、对新树逐一 resolve 断言存在（`grep -oE` + 小脚本）——专抓层级位移的 off-by-one。
3. JSON parse：两 `plugin.json` 合法（`node -e`/`jq`）；`.claude/settings.json` + `marketplace.json` 已由同伴提交为 `xps-marketplace`（本任务不碰，只**只读核验**二者值一致、且全仓 live 无 `intercom-marketplace` 残留）。
4. `git log --follow` 抽验一个迁移文件确认历史随迁存活。
5. 根 README/CLAUDE/CONTRIBUTING + 插件 CLAUDE 交叉指针闭环、无悬挂。
6. **派独立对抗复审 subagent** 审合并态全局（发现 + 修复方案两者都过共识）：专扫改名全命中面完整性、链接 off-by-one、untracked 避让是否有误伤、commit 声称与实际是否相符、intercom-sweep 全类型是否漏面。**闭环**：修复后回到同一复审者确认，逐条 AGREED/NOT-RESOLVED/NEW-ISSUE，迭代到共识——**绝不单方自 certify**。
7. 产出「因迁移失效但属 untracked 同伴 WIP、未代改」的链接清单 + **H2 已代改的 `claude-remote-3rd/` 跨子项目入站链接清单**，交属主处理/知会。

### Phase 6 — 活文档写回 + 归档本 spec + 记忆
- 更新新根 `README.md` 与 `plugins/intercom/docs/README.md`（索引）反映现状。
- relocation spec（`docs/superpowers/specs/2026-07-05-…`）实施完毕 → 按归档纪律移交 `plugins/intercom/docs/archive/`（或根归档区）+ 加现状注解 banner。
- 本 plan 文件落到 `plugins/intercom/docs/plan/`（或 `docs/plan/`）。
- 记忆：`docs/memory/knowledge-routing-docs-vs-memory.md` 补/新增一条「插件文档就近、根为 marketplace 面」路由规则；同步 `MEMORY.md` 索引。

## 落地后须人工动作（本会话无法自动化）
- marketplace 改名 = 事实上的插件重装 → **广播告知同伴**重新 `add`/register 为 `xps-marketplace` 并新开会话。本会话无 chat 工具，**由用户手动广播或授权后另行处理**。（配置面 `marketplace.json`/`settings.json` 已由同伴 `dbd5c34` 提交，此广播是补充告知重装动作。）
- 知会 `claude-remote-3rd/` 属主：其 tracked docs 里的跨子项目入站链接（Phase 4 H2 已代改的 `../../../docs/{SUBAGENT,ARCHITECTURE}.md`→`plugins/intercom/docs/…`）随本次迁移改动。（其 `.claude/settings.json` 的 marketplace 名同伴已在 `dbd5c34` 一并改好，无需动作。）

## 验证清单（复述）
- [ ] 全仓 live 引用无 `intercom-marketplace` / 无裸根 `(CHANGELOG.md)` / 无根 `docs/ARCHITECTURE`（豁免历史+本 spec+untracked 同伴）
- [ ] 迁移簇 + 被编辑文件所有相对链接机械 resolve 通过
- [ ] 两 `plugin.json` JSON 合法；只读核验 `marketplace.json`/`settings.json`（同伴已提交）值一致为 `xps-marketplace`
- [ ] `git log --follow` 历史存活
- [ ] 独立对抗复审闭环达成共识
- [ ] 每次提交 `git diff --cached --name-status` 暂存集纯净（只含本任务文件）
