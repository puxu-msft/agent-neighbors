# idle 唤醒方法全景矩阵(源码 + 实证)

> 目标:让 neighbors 在 `send` 后唤醒一个 idle 的目标会话。
> 唤醒的物理本质(§SUMMARY):向 `queuedCommands` 入队一条 queued_command 并 drain。
> 本地插件能产生的 origin.kind 只有 `task-notification` 与 `auto-continuation`;
> `peer/coordinator/channel` 由服务端 CCR 注入、客户端不可伪造。

| # | 方法 | 唤醒 idle? | 插件本地可达? | 事件驱动? | 寻址到具体会话 | 工/险 | 裁决 |
|---|---|---|---|---|---|---|---|
| **A** | **background task 完成 → task-notification**(watcher) | ✅ **已端到端实证** | ✅ Claude 调 `Bash(run_in_background)` | ✅ `fs.watch` | ✅ 每会话自带自己的 watcher | 低/低 | ✅ **推荐·已走通** |
| B | `/loop` + `ScheduleWakeup` → auto-continuation | ✅(定时器) | ✅ 自驱、用户显式 | ❌ 轮询 | ✅ | 低/低 | 备选(费 token、非实时) |
| E | IDE WebSocket(`:56969`,authToken,`at_mentioned`/`userInput`) | 很可能✅ | ⚠️ 本地+已认证,但协议未公开 | ✅ 推送 | ❌ **端口=每工作区,非每会话** | 高/高(扰动活会话) | 潜在"真外部唤醒",但寻址硬伤 + 脆弱 → 暂缓 |
| C | cron 存盘 `scheduled_tasks.json` 外部注入 | 不明 | ✗ 基本会话自驱 | — | — | — | 降级 |
| D/F | peer/coordinator / `internalEventReader` | ✅ | ✗ 服务端 CCR、不可客户端设置 | — | — | — | 不可达 |

## A 的端到端实证(本会话)
- 布置:空 testbox + **detached 非 harness 跟踪** writer(40s 后写 `incoming.json`,替身=邻居 send)
  + watcher 作为**唯一被跟踪**的 background task 监听 testbox。
- 结果:`WATCHER_FIRE why=fs.watch files=incoming.json`;真实 `<task-notification>` task-id=watcher;
  用户零输入下被唤醒。→ `外部写入 → fs.watch → exit → idle 唤醒` 闭合,且唤醒确由 watcher(非 writer)产生。

## 关键工程结论(A 的最小落地形态)
1. watcher 唯一职责 = **有未读时 exit**;**不搬运消息内容**(内容仍走现有 PostToolUse→deliver)。
2. 唤醒靠 background-task,内容靠现有 hook 投递 → **职责分离、改动最小**(加一个 watcher.mjs + 武装/re-arm 约定)。
3. 唯一脆弱点:re-arm 靠"Claude 醒来后主动重启 watcher"(hook 不能代劳);漏一次=优雅降级回现状(消息不丢)。
4. 监听对象应为本会话 alias 的 `inbox/new` + `broadcastDir`(广播需比对 cursor/maxId)。

## E 若要追(留作可选深挖)
- 需逆向 IDE↔CLI 的 WS/MCP 帧格式,确认 `userInput`/`at_mentioned` 是否触发回合(唤醒)而非仅排队。
- 必须解决"每工作区端口无法区分同工作区多会话"——否则多邻居场景投递会串。
- 对运行中会话有干扰风险,需只读试探,严禁在生产会话上盲发。
