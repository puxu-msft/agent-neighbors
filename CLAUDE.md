# CLAUDE.md — my-claude-plugins monorepo 工作纪律

本仓库是 xp 围绕 Claude Code 的自研基地，由**三支柱**构成：**① 插件 marketplace**（`plugins/<name>/`，如 `intercom`、`codex-subagent`）、**② Claude 机制探索**（`exp/` PoC / 逆向、`tools/` 工具、`refs/` 参考）、**③ 私有云子项目**（`claude-remote-3rd/`，第三方 session/bridge 栈，自带完整文档骨架）。**各插件 / 子项目自身的架构 / 用法 / 开发纪律见其自己的目录**（如 [plugins/intercom/CLAUDE.md](plugins/intercom/CLAUDE.md)、各 `README.md` / `docs/`）。可复用的**跨支柱**工作经验记忆库见 [docs/memory/MEMORY.md](docs/memory/MEMORY.md)（每轮自动载入，是背景召回）。本文件是**必须始终遵守的仓库级指令**，优先级高于背景记忆——下述纪律对三支柱通用。

## 核心约束：多会话共享同一个 git 工作树

本项目常被**多个并行 Claude 会话（peers）同时开发，它们共享同一个 git 工作树与 index**。这是本仓库区别于普通单人仓库的根本约束——以下纪律因此**必须始终遵守**（每条的来龙去脉、战例见所指记忆，本处只给铁律）：

> **命令级操作手册在配套 skill**：这套纪律的可移植、**完整命令级 how-to**，已固化为 `git-commit-discipline` 插件的 **`avoiding-shared-worktree-conflicts`** skill（含本节覆盖不到的进阶配方：同文件 hunk 共存的 **filtered-patch**、只藏自己文件的 **partial stash**、worktree→lock→pathspec 的**隔离阶梯**）。**做并发编辑的 git 操作前优先用 Skill 工具调用它取配方**；本节与 `docs/memory/` 只保留必守铁律 + 指针，skill 是深层手册。该 `git-commit-discipline` 插件**同时提供一个 reactive PreToolUse guard hook**（运行前拦 `git add -A` / `reset --hard` / `clean -f` 等会卷走或摧毁同伴 WIP 的命令）**与本 skill**（教对的工作流），二者互为正反面（hook 拦坏命令，skill 教对的做法）。reactive guard 由插件统一提供，本仓库不再自带 hook 脚本。

- **暂存只用精确 pathspec；绝不对共享树做整树破坏性操作。** 一律 `git add -- <paths>` / `git commit -- <paths>`，**绝不** `git add -A` / `git add .` / `git commit -am`——否则会把别人未提交的改动 sweep 进你的提交。提交前 `git diff --cached --name-status` 验暂存集只含自己的文件。**同理绝不对共享 main 树跑 `git clean -d` / `git restore` / `git reset --hard`**——它们对别人未提交的 WIP 没有 pathspec 安全，会**永久摧毁**同伴的在途改动；确需清理**别用裸 `git stash -u`**（会把同伴未提交 WIP 一并卷进你的 stash）——按 skill 的 partial-stash 配方只藏自己点名的文件，或在自己的 `git worktree` 里做。背景见 [docs/memory/git-fine-grained-staging.md](docs/memory/git-fine-grained-staging.md)。

- **每阶段落绿即提交。** 每完成一个逻辑阶段、构建绿了就用 pathspec 提交（conventional commits），不堆 catch-all、不让半成品 / 红工作树长期挡住别人。背景见 [docs/memory/git-fine-grained-staging.md](docs/memory/git-fine-grained-staging.md)。

- **碰共享文件前先协调。** 开工 `list` 看同伴在改什么、`status` 设自己的任务区域；改共享文件前 `send` 预告要碰的文件 / 区段并确认**零重叠**才动手；需对方确认才闭环时带 `expects_reply: true`（裸消息会被吸收、不回）。共享资源（构建输出目录、`lock` 锁、外部独占资源）即使代码零重叠也要串行化。背景见 [docs/memory/multi-session-neighbors-coordination-loop.md](docs/memory/multi-session-neighbors-coordination-loop.md)、[docs/memory/neighbors-coordination-expects-reply.md](docs/memory/neighbors-coordination-expects-reply.md)。

- **收尾按归属 triage，不信 channel 的 git 断言。** 被问「还有没有收尾的」时，用真 git（`git show <c>` 看 author、`list` 的活动资源锁区块看谁锁着）核实每一项 dirty / 红的归属，不轻信 channel / 同伴的过时断言；同伴把任务派给你 ≠ 任务归你，不归你就 redirect、绝不 clobber 别人 ENGAGED 的在途树。背景见 [docs/memory/closeout-triage-by-ownership.md](docs/memory/closeout-triage-by-ownership.md)。

## 开发纪律 skill

仓库根 `.claude/skills/`（随仓库分发给所有 peer/worktree）固化了触发式开发纪律,做对应工作前用 Skill 工具调用取完整 how-to;`docs/memory/` 对应条目已瘦成钩子+指针,skill 是深层手册:

- **`spec-plan-exec-workflow`**（通用，仓库级）— 开工非平凡单元/ExitPlanMode/报「完成」前:spec→plan→exec→verify,每边界独立对抗复审 + 双边闭环 + 全仓收尾。
- **`intercom-sweep`**（**intercom 专属，暂居仓库根、待后续归位 `plugins/intercom/`**）— 改名/删符号、修归一化或比较类 bug、blanket replace、声称「扫干净了」前:全仓全类型 grep + 逐 hit triage(点名 allowed-tools 白名单等非代码面)。
- **`intercom-test-discipline`**（**intercom 专属，暂居仓库根、待后续归位 `plugins/intercom/`**）— 写改测试、判 wire/格式正确性:测行为不 byte-pin 模板、wire 用独立 oracle、reviewer 修复建议先自验。

## 活文档与知识沉淀

**各插件 `docs/` 是活文档，任务完成即回写。** 凡改动了某插件的机制 / 架构 / 用法 / 接口 / 配置的任务，**收尾时必须回头更新受影响的常驻活文档**（如 `plugins/<name>/docs/ARCHITECTURE.md`、该插件 README、文档索引），让它们始终反映现状——**绝不**让完成的机制只散落在 commit message、git history、或某个一次性 spec 里。自检一句：「这个完成的机制 / 决策，未来的人从哪个**常驻**文档能看到？」若答案只有 git log 或孤立 spec，就先补活文档再收尾。删过时 pending 记忆是「移除旧的」，更新活文档是「沉淀新的」，**把不再反映现状的常驻文档归档+注解是「封存旧的」**——三者配套、缺一不可。背景见 [docs/memory/completion-updates-docs.md](docs/memory/completion-updates-docs.md)。

**陈旧文档归档而非删除或弃置。** 一份常驻文档（完成特性的设计 spec/plan、或被取代的顶层文档）不再是「当前如何/为什么」的权威时，**移进该插件的 `docs/archive/` 并加现状注解**（头部 banner：现状四分类 + 为何过时/被什么决策或证据取代 + 指向 ARCHITECTURE/CHANGELOG；关键误导句加删除线；**保留正文不重写**；修所有入站指针、登记索引）——既不留在原地误导、也不抹掉「当时怎么想的」历史。完整流程（何时 / 怎么 / 规模化派子代理）见对应插件的 `docs/archive/README.md`（如 [plugins/intercom/docs/archive/README.md](plugins/intercom/docs/archive/README.md) 的「归档流程」）。

**新知识按性质选面**（详见 [docs/memory/knowledge-routing-docs-vs-memory.md](docs/memory/knowledge-routing-docs-vs-memory.md)）：某插件 / 子项目的项目细节（架构 / 用法 / 进度 / 尝试结论）→ 该插件 `plugins/<name>/docs/` 或子项目自己的 `docs/`；必守的硬规则 → 仓库级本 CLAUDE.md 或插件级 `plugins/<name>/CLAUDE.md`；有召回价值的**跨支柱**经验 / 参考 → `docs/memory/`（同步更新 `MEMORY.md` 索引）；**触发式可复用流程纪律 → `.claude/skills/`**；屡犯的规则 → 机械 hook。每份完整内容只在一个面定居，其余面留指针。
