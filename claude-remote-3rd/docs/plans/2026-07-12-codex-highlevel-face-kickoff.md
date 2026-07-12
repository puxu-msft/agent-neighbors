# Kickoff — codex 高层意图面 + pull/push 模式化 实施

> 新会话开始指令。复制本文件内容作为新会话首条消息即可无缝接续。

## 你要做什么

实施 codex-subagent 的「高层意图面 + pull/push 运行时模式化 + message/text 分流」重构。**规划已完全定稿并经多轮评审收敛,你的任务是按 plan 做 8 Phase 的 subagent-driven 实施。**

## 先读(按顺序)

1. **实施计划(你的执行蓝本)**:[claude-remote-3rd/docs/plans/2026-07-12-codex-highlevel-face-plan.md](2026-07-12-codex-highlevel-face-plan.md)
   - 8 Phase。**开头的「⚠️ Plan-review 修订原则」节必读**——它是 Claude 技术评审揪出 3 BLOCKER + 4 MAJOR 后的核心修订,贯穿所有 Phase(跨阶段红管理 + 3 条接线契约)。
   - Phase 1 逐 step 详实;Phase 2-8 给 Files/Interfaces/契约锚点 + 关键代码方向(现状行号已核实),按 TDD 展开。
2. **规格(what & why)**:[claude-remote-3rd/docs/spec/2026-07-12-codex-highlevel-face-pullpush.md](../spec/2026-07-12-codex-highlevel-face-pullpush.md)
   - 经 Claude 三轮 + GPT 两轮对抗评审收敛。§10「实现契约」+ 末尾「已解决/GPT 评审」段记录了每条评审的处理。
3. **背景(已交付的两层化,本重构建立其上)**:[claude-remote-3rd/docs/spec/2026-07-12-codex-two-layer-tools.md](../spec/2026-07-12-codex-two-layer-tools.md)

## 关键上下文(交接要点)

**这是什么的第二步:** codex-subagent 已完成「两层化」重构(低层 `ll_*` + 高层 `spawn`/`await`,commits `5fc8e49..8c9612f` 已合入 main)。本次是在其上补齐**高层意图面 6 裸名 + pull/push 模式化**。

**最终工具面(实施目标):**
- 低层 11:`ll_open`(原 ll_start)/`ll_send`/`ll_answer`/`ll_interrupt`/`ll_poll`/`ll_recv_mode`(新)/`ll_status`(新)/`ll_await`(反转)/`ll_stop`/`ll_list`/`ll_resume`
- 高层 6:`spawn`/`send`(三合一)/`poll`/`recv`/`stop`/`resume`

**核心范式:** push 唯一高层异步交付;`ll_recv_mode` 运行时切 pull/push + 设通道级 categories 过滤(handle 持久状态);`message`=带 `⟦to-claude⟧` sentinel 定向恒送 / `text`=非定向(尾部=蒸馏结论)/ `completion`=每 turn 结论帧(通用 TURN_COMPLETED 路径唯一生成、写 ring、属 forced-core);删 push_filter + reap-persist 持久快照;`ll_await` 反转为「阻塞等状态变化」。

**几处用户亲自裁决的关键点(别擅改):**
- 累积器**只收 text**(不收 message)——message 走恒送独立通道,不掺结论(用户驳回了评审的 message∪text)。
- **B2 多消费者 handle 互踩 = 已知限制、知情接受**——不加隔离机制,只在 poll 工具描述加警告(用户裁决)。
- lifecycle = 控制面(出口恒过);sentinel 是可换分流手段但分类语义+message_refs 是硬契约。

## 实施纪律(务必遵守)

- **改 broker 源,不改 vendored**:改 `claude-remote-3rd/codex-broker/src/`,每 Phase 收尾 `cd plugins/codex-subagent && bun scripts/sync-core.mjs` 再生成。
- **共享 worktree + 并发 peer**:精确 pathspec 提交,禁 `-A`/`-am`,提交前 `git diff --cached --name-status` 验;**绝不碰 peer 文件**(SKILL.md/docs/memory/oma/teleport/intercom)。
- **grep 用 `rg -uu` 或 `grep -a`**(manager.mjs 含 NUL,ugrep/rg 默认跳过,用 `grep -a` 或 `cat`)。
- **每 Phase 收尾 test-selfcheck 两侧全绿是硬门**;破坏性改动+其打红的 legacy 测试并入同一 Phase(见 plan 修订原则 A)。
- **subagent-driven**:每 Phase/Task 派 fresh subagent + 两阶段评审(spec 合规 + 代码质量);**给 implementer subagent 放开 Edit/Write 工具**(本次规划期踩过坑:ecc:planner 无写权导致空转)。
- **subagent 幻觉委派警惕**:曾遇 implementer 误报「已委派」实则没做/偷偷 commit;别信自述,查 `git log`/磁盘/跑测试。
- **ledger**:进度记 `.superpowers/sdd/codex-two-layer-progress.md`(已有本特性前序记录)。

## 独立评审资源

- **GPT 异血统评审可用且极有价值**:用现役 codex-subagent 插件 `mcp__plugin_codex-subagent_codex__ll_start`(真 GPT-5 血统,billed 已预授权)派评审。它在 spec 阶段两轮揪出 Claude 三轮共同盲区(多消费者/游标数学/交付真空)。plan/合并态评审也建议派一轮。注意其后端(localhost:4141)偶发断连,断了 resume 重问、要求简短输出降风险。

## 实施顺序

Phase 1 → 2 → 3(最难,评审重灾区)→ 4 → 5 → 6 → 7 → 8。每 Phase:派 implementer(TDD)→ review-package → task reviewer(spec+质量)→ 清 Critical/Important → 记 ledger → 下一 Phase。

## 收尾(8 Phase 后)

- 合并态评审(含 GPT 异血统)。
- billed 真机验收:message/text sentinel 遵守度、completion 每 turn、pull/push 切换、呈现层块。
- 活文档同步(ARCHITECTURE/README/CHANGELOG)+ ROADMAP 里程碑 + MEMORY 指针。

从 Phase 1 开始。有硬分叉/破坏性操作/与 plan 矛盾才停下问用户,否则按 plan 连续执行。
