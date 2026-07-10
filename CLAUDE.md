# 项目仓库级指令

用户 xp 是本项目唯一管理员，用户级指令是共享的项目级指令，遵守用户级指令，除非项目级指令将其覆盖改写。

本项目没有「团队」或「组织」概念，所有 peer 都是 Claude 智能体会话，代码由 Claude + Codex 等智能体开发。

本仓库是用户围绕 Claude Code 的自研基地，由**三支柱**构成：
1. **插件 marketplace**（`plugins/<name>/`，如 `intercom`、`codex-subagent`）;
2. **Claude 机制探索**（`exp/` PoC / 逆向、`tools/` 工具、`refs/` 参考）;
3. **私有云子项目**（`claude-remote-3rd/`，第三方 session/bridge 栈，自带完整文档骨架）。

各插件/子项目维护自身的文档（甚至子项目指令）。

**跨支柱**的、可复用的工作经验记忆库见 [docs/memory/MEMORY.md](docs/memory/MEMORY.md)（每轮自动载入，是背景召回）。本文件是**必须始终遵守的仓库级指令**，优先级高于背景记忆——下述纪律对三支柱通用。

## 主工作树被多会话共享，可能出现并发改写

区别于普通的单人仓库，本项目常被多个并行 peers 同时改写，你和它们**有可能就地使用**共享的主工作树、暂存区。因此，以下纪律因此必须始终遵守：

- 命令级操作手册已固化为 `git-preference:avoiding-shared-worktree-conflicts` 技能，做并发编辑的 git 操作前**必读**。
- `git-preference` 插件同时启用了一个 **reactive PreToolUse guard hook**，运行前拦 `git add -A` / `reset --hard` / `clean -f` 等会卷走或摧毁同伴 WIP 的命令。

为了强调，这里重复一些纪律：
- 建议使用 `git worktree`。
- 暂存只用精确 pathspec；绝不对共享树做整树破坏性操作。一律 `git add -- <paths>` / `git commit -- <paths>`，**绝不** `git add -A` / `git add .` / `git commit -am`——否则会把别人未提交的改动 sweep 进你的提交。提交前 `git diff --cached --name-status` 验暂存集只含自己的文件。
- **绝不**对共享 main 树跑 `git clean -d` / `git restore` / `git reset --hard`——它们对别人未提交的 WIP 没有 pathspec 安全，会**永久摧毁**同伴的在途改动；确需清理别用裸 `git stash -u`（会把同伴未提交 WIP 一并卷进你的 stash）。

> 除上面的列表外，用户已要求把散落在本仓库内的、重复的 Git 纪律移走（并入上游 `git-preference`），如果你发现尚有遗留者，直接继续清理。

## 仓库内技能

仓库根 `.claude/skills/` 包含一组用户和 peers 认为值得总结固化的触发式技能、纪律等，考虑使用它们、并随着开发改进和丰富它们。

- **`intercom-sweep`**（**intercom 专属，暂居仓库根、待后续归位 `plugins/intercom/`**）— 改名/删符号、修归一化或比较类 bug、blanket replace、声称「扫干净了」前:全仓全类型 grep + 逐 hit triage(点名 allowed-tools 白名单等非代码面)。
- **`intercom-test-discipline`**（**intercom 专属，暂居仓库根、待后续归位 `plugins/intercom/`**）— 写改测试、判 wire/格式正确性:测行为不 byte-pin 模板、wire 用独立 oracle、reviewer 修复建议先自验。

## 活文档与知识沉淀

**根据插件/子项目的性质，知识沉淀有不同归宿**（详见 [docs/memory/knowledge-routing-docs-vs-memory.md](docs/memory/knowledge-routing-docs-vs-memory.md)）：某插件 / 子项目的项目细节（架构 / 用法 / 进度 / 尝试结论）→ 该插件 `plugins/<name>/docs/` 或子项目自己的 `docs/`；必守的硬规则 → 仓库级本 CLAUDE.md 或插件级 `plugins/<name>/CLAUDE.md`；有召回价值的**跨支柱**经验 / 参考 → `docs/memory/`（同步更新 `MEMORY.md` 索引）；**触发式可复用流程纪律 → `.claude/skills/`**；屡犯的规则 → 机械 hook。每份完整内容只在一个面定居，其余面留指针。

## 积极主动胜于被动请示

遇到平凡报错，直接开始排查，**不必先问**是否属于自己的职责范围，如果改动很小就直接改掉。如果发现改动不再平凡，则停下这次即兴分析，将已知信息记入写入项目待办，然后大声请示用户。

**真实后端 billed 运行已预授权**：用户长期、跨支柱地预授权：当任务需要用**真实上游 / 真实后端**跑 billed 的 E2E、探针、冒烟（真 claude、真模型 API、真 managed-agents 后端等），**judicious 地直接跑、不要先问**——把这类**已授权动作降级成确认题是错的**。judicious = 范围可控、有隔离（独立 `CLAUDE_CONFIG_DIR` / 测试 namespace）、不重复烧预算。一般安全纪律仍适用（破坏性 / 不确定操作先核实）；预授权只针对「billed 真后端调用本身」，不豁免其它风险。背景战例见 [docs/memory/billed-real-backend-preapproved.md](docs/memory/billed-real-backend-preapproved.md)。
