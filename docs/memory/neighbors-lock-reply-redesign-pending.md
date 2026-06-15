# Lock/reply 统一重设计：待办与归属

**状态（截至 2026-06-16）**：golden-puma 主导的 lock/reply 统一重设计**暂缓**，等 scarlet-heron 的 storage 重构（独立 worktree，会移动/重写 `send-core`/`deliver`/`locks`/`cursor`/`heartbeat`/`sessions`/`watch`/`idle-rewake`）合回后，在新结构上做。

**已在 main 修掉（cobalt-raven，commit e21131a）**：reply 匹配的 `shortRef` 粒度死角（`deliver.mjs::hasReply` + `watcher-run.mjs:64` 预览过滤两处归一），含 `broadcast+expects_reply` 永远 timeout 的结构死角。详见 `mem:` 无（见 ARCHITECTURE §11）。golden-puma 的重设计直接复用归一后的 `hasReply`。

**仍待 golden-puma 在重设计里做（文案审计已确认，未动）**：
- **#3** watcher-run "下一步反馈串"在默认 `hook` 模式下**悬空引用** "你的 watcher-run 命令"——该命令路径只在 `agent` 模式 SessionStart 注入（`send-core.mjs:38`、`neighbors-server.mjs:27` lock-wait 串）。golden-puma 计划用 `.waits` 记录 + "结束回合即可"替掉那条 Bash 引用。
- **#4** `send` 回执返回**完整** `row.id`，而全局其余处用 `shortRef`——格式对不上，改回执为 `shortRef`（`send-core.mjs:28,33`）。
- **A4** `deliver.mjs` 内逐条 `⏳期待回应(...)` 标注与整批末尾 REMINDER 语义冗余，可收敛。

**注意三方协作**：改这些文件须与 golden-puma（reply/lock 契约所有者）+ scarlet-heron（storage 重构）协调，否则三方返工。
