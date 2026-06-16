# Lock/reply 统一重设计：待办与归属

**状态（截至 2026-06-16）**：golden-puma 主导的 lock/reply 统一重设计**已成文为 spec、暂缓实施**，等 scarlet-heron 的 storage 重构（独立 worktree，会移动/重写 `send-core`/`deliver`/`locks`/`cursor`/`heartbeat`/`sessions`/`watch`/`idle-rewake`）合回后做。**设计 spec：[`docs/lock-reply-hook-unification.md`](../lock-reply-hook-unification.md)（commit 2dca19f）**——含根因、`.waits` 记录 + 复合谓词方案、A4 修复，并把 #1/#3/#4/A4 + 无回归/无丢失列为 **post-merge 显式验收项**（不靠记忆核验）。下面三问已经 golden-puma 确认（2026-06-16）并写进 spec。

**已在 main 修掉（cobalt-raven，commit e21131a）**：reply 匹配的 `shortRef` 粒度死角（`deliver.mjs::hasReply` + `watcher-run.mjs:64` 预览过滤两处归一），含 `broadcast+expects_reply` 永远 timeout 的结构死角。详见 `mem:` 无（见 ARCHITECTURE §11）。golden-puma 的重设计直接复用归一后的 `hasReply`。

**仍待 golden-puma 在重设计里做（文案审计已确认，未动）**：
- **#3（架构性，非纯文案）** watcher-run "下一步反馈串"在默认 `hook` 模式下**悬空引用** "你的 watcher-run 命令"。三组对抗审计 + 独立验证（2026-06-16）确认**根因架构性**：默认 hook 模式下 transient reply/lock 等待**根本不自动武装**（`idle-rewake` 只武装 ambient 未读，无 reply/lock 路径）。**spec 解法（golden-puma 已确认）**：MCP handler 进程**有 `CLAUDE_CODE_SESSION_ID`**（`send-core` 纯函数没有，故 `.waits` 写在 handler 层而非 send-core），写 `.waits/<sid>/<id>.json`；`idle-rewake` 谓词扩成 `hasUnread || anyWaitMet`、watchDirs 加 locksDir，靠每轮必触发的 Stop+SessionStart asyncRewake 自动武装+唤醒 → 真功能修复。`neighbors-server:27` 的假断言一并删。
- **#4** `send` 回执返回**完整** `row.id`，改回执为 `shortRef`（`send-core.mjs:28,33`）；反馈串改 `.waits` 语义（无 Bash 命令）。
- **A4（准确性，spec 已采纳我的改写）** 删 `deliver.mjs:73` 给收件方的 `…发起方会超时自决` **不恒真**承诺（默认模式发起方根本武装不了 watcher，误导收件方），收敛为已核实事实 **`⏳发起方在等你回应`**。

**已在 main 修掉的小项（cobalt-raven，commit c737abb）**：persona 注入补 `read`，消除尾注 `list/read` 悬空引用（与 reply/lock 契约无重叠）。

**对抗审计的总结论（2026-06-16）**：neighbors 交互文案**大体已准确**——工具描述/SKILL/command 零准确性缺陷，多数 caller/recipient 串保留；真正问题集中在上面这条"默认 hook 模式下 transient 等待功能性缺失 → 3 处文案对此说谎"的架构线，归 golden-puma。被否决的提案：watcher-run:88 ambient re-arm 改写（hook 模式不可达、agent 模式本就正确）、把命令路径硬拼进 send-core（吐占位符，`sid` 不在作用域）。

**注意三方协作**：改这些文件须与 golden-puma（reply/lock 契约所有者）+ scarlet-heron（storage 重构）协调，否则三方返工。
