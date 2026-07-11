---
name: knowledge-routing-docs-vs-memory
description: 知识按性质路由到四个面——项目细节(描述/用法/架构/进度/尝试结论)→docs；命令式必守规则→CLAUDE.md(指令层,override 默认、保证动手时 fire)；有召回价值的经验/参考/在途/指针→memory；屡犯的规则→机械 hook。不两处写全文，但 memory 可对其它面留「索引+简介」指针(指针≠重复)
metadata:
  node_type: memory
  type: feedback
  originSessionId: ab97a108-a888-4e3d-9ff9-978cfad2fd29
---

**一句话铁律：每份完整内容只在一个面定居；其余面最多留指向它的指针。绝不把同一份完整事实写两遍。**

沉淀知识时，按其**性质**选最合适的面（用户规则，2026-06-16 立，2026-06-17 扩为四面）：

**① 项目细节 → 项目文档（docs/*.md），不进记忆。**
项目描述、用法、架构设计、各任务进度、各种尝试的结论——关于某个具体事物的事实，归**就近的**文档结构。本仓库是多插件 monorepo：**某插件的事实归该插件 `plugins/<name>/docs/`**（如 `plugins/intercom/docs/ARCHITECTURE.md`、该插件 README、`plugins/<name>/docs/archive/` 设计/计划时点快照）；**跨插件 / marketplace 层面**的事实归仓库根（根 README、`docs/`）。in-flight 的设计/计划由 superpowers 暂存、完成后归对应插件的 `docs/archive/`。记忆里最多留一个指向它的指针（见「指针规则」）。

**② 命令式、必须始终遵守的规则 / 纪律 → CLAUDE.md（指令层）。**
CLAUDE.md 是**权威指令、override 默认行为、每轮常载**——它保证规则在动手那一刻真的 fire；而记忆只是「背景上下文，可能相关也可能不相关」，触发力弱。所以一条「必须照做」的硬规则，本质是指令、不是召回素材。按作用域选层：
- **跨项目的用户工作偏好** → 用户级 `~/.claude/CLAUDE.md` 体系（属用户自己的领域，**不擅自重构**，只在用户授权时动）。
- **整个仓库 / 跨插件的工作约定** → 仓库根 `./CLAUDE.md`（随仓库走、同伴共享；multi-plugin monorepo 的共享工作树纪律、协调、知识路由住这里）。
- **仅某个插件的开发约定** → 插件级 `plugins/<name>/CLAUDE.md`（就近，回指根 CLAUDE 的全局纪律）。

**③ 有召回价值的经验教训 / 参考事实 / 在途状态 / 指针 → 记忆。**
记忆的长处是**召回有故事弧的经验**（机制、代价、当时为何觉得对、后来怎么塌的），不是强制执行。可迁移的原则若更宜厚叙，住记忆；纯参考事实（如平台行为）住记忆；尚无文档归宿的在途项目状态可暂以 `project` 类记忆跟踪，定论后迁文档并瘦成指针（见用户级规则 `sync-live-docs` / 项目 CLAUDE.md 活文档管理段）。

**④ 反复被违反的规则 → 机械强制（PreToolUse / pre-commit hook）。**
同一规则屡次失守 = 信号：不是再写一遍就记得住，而是该升级到 hook 拦截（见 [[memory-writing-rich-body-terse-index]] 标准 4）。

**指针规则（贯穿四面）：** 凡内容定居在某个面、却在别处仍有发现 / 召回价值——尤其**完成任务的纪律流程、建议、runbook**——就在记忆侧留一行钩子 + 一句话简介指过去。指针是引用，**不算**两处重复；重复禁的是同一份**完整事实**写两遍。CLAUDE.md 持某条硬规则时，记忆可留它的经验背书 + 指针，而非把规则正文再抄一遍。

**Why:** 四个面各有所长——docs 是项目事实的真相源、CLAUDE.md 是必守规则的执行力、memory 是经验的召回入口、hook 是屡犯的兜底。错配就失效：硬规则塞进记忆 → 被当「可能不相关」的背景、动手时不 fire；项目状态塞进记忆 → 与文档重复漂移；经验压成 CLAUDE.md 一行指令 → 丢了召回时最值钱的来龙去脉。指针化解「单点定居」与「多处可发现」的张力。

**How to apply:** 保存前先判性质——**是本项目的细节吗？**→ docs（记忆最多留指针）。**是必须始终照做的硬规则吗？**→ CLAUDE.md（跨项目→用户级且需授权，仅本仓库→项目级），记忆留经验背书 + 指针。**是有故事的经验 / 参考事实 / 在途状态吗？**→ 记忆。**这条规则我已反复违反吗？**→ 升级 hook。同一份完整事实绝不两处都写全文，但指针越多越好。例子：纯经验原则 [[meaningful-complete-not-minimal]]、[[verify-blocker-on-real-runtime-not-code-reading]]；项目状态指针 [[channel-self-probe-pending-acceptance]]（landed 的 [[storage-1b-carried-followups]] 已按归属归档进 `plugins/intercom/docs/archive/memory/`）；写法标准 [[memory-writing-rich-body-terse-index]]。
