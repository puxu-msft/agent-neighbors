# Lock/reply 统一重设计：待办与归属

**状态（截至 2026-06-16）**：golden-puma 主导的 lock/reply 统一重设计**暂缓**，等 scarlet-heron 的 storage 重构（独立 worktree，会移动/重写 `send-core`/`deliver`/`locks`/`cursor`/`heartbeat`/`sessions`/`watch`/`idle-rewake`）合回后，在新结构上做。

**已在 main 修掉（cobalt-raven，commit e21131a）**：reply 匹配的 `shortRef` 粒度死角（`deliver.mjs::hasReply` + `watcher-run.mjs:64` 预览过滤两处归一），含 `broadcast+expects_reply` 永远 timeout 的结构死角。详见 `mem:` 无（见 ARCHITECTURE §11）。golden-puma 的重设计直接复用归一后的 `hasReply`。

**仍待 golden-puma 在重设计里做（文案审计已确认，未动）**：
- **#3（架构性，非纯文案）** watcher-run "下一步反馈串"在默认 `hook` 模式下**悬空引用** "你的 watcher-run 命令"——该命令路径只在 `agent` 模式 SessionStart 注入（`send-core.mjs:38`、`neighbors-server.mjs:27` lock-wait 串）。三组对抗审计 + 独立验证（2026-06-16）确认**根因架构性**：默认 hook 模式下 transient reply/lock 等待**根本不自动武装**（`idle-rewake` 只武装 ambient 未读，无 reply/lock 路径），且 `send-core`/lock 文案处**拿不到 `sid`/插件根**，无法吐出可运行路径——故**不能靠改文案修**，须 golden-puma 计划的 `.waits` 记录 + "结束回合即可" 架构方案。`neighbors-server:27` 的 "（SessionStart/提醒里给过）" 是**主动断言一个并未发生的投递**，最该删。
- **#4** `send` 回执返回**完整** `row.id`，而全局其余处用 `shortRef`——格式对不上，改回执为 `shortRef`（`send-core.mjs:28,33`）。
- **A4（升级为准确性，非仅冗余）** `deliver.mjs:73` 给收件方的逐条 `⏳期待回应(无相关信息可不回，发起方会超时自决)`：① "发起方会超时自决" **不恒真**——只在发起方武装了 reply-watcher 时成立，而默认 hook 模式发起方根本武装不了（见 #3），故该承诺**误导收件方**以为"对方有兜底、不回也行"；② "无相关信息可不回" 与末尾 REMINDER 重复。建议收敛为只陈述已核实事实，如 `⏳发起方在等你回应`，把"可不回"交回 REMINDER。

**已在 main 修掉的小项（cobalt-raven，commit c737abb）**：persona 注入补 `read`，消除尾注 `list/read` 悬空引用（与 reply/lock 契约无重叠）。

**对抗审计的总结论（2026-06-16）**：neighbors 交互文案**大体已准确**——工具描述/SKILL/command 零准确性缺陷，多数 caller/recipient 串保留；真正问题集中在上面这条"默认 hook 模式下 transient 等待功能性缺失 → 3 处文案对此说谎"的架构线，归 golden-puma。被否决的提案：watcher-run:88 ambient re-arm 改写（hook 模式不可达、agent 模式本就正确）、把命令路径硬拼进 send-core（吐占位符，`sid` 不在作用域）。

**注意三方协作**：改这些文件须与 golden-puma（reply/lock 契约所有者）+ scarlet-heron（storage 重构）协调，否则三方返工。
