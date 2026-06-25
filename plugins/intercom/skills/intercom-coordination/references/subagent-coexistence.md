# 会话内派 subagent 时如何安全避让 intercom

> **立场锚定**：本插件对 subagent 的立场是「**subagent 不作为通信参与方，本插件不为其加支持**——非同伴，不加支持」（决策见 [docs/SUBAGENT.md](../../../../../docs/SUBAGENT.md)）。本文**不是**「让 subagent 接入 intercom」的指南，而是讲在 intercom 活跃的会话里派生 subagent 时，如何让它**要么干净代发、要么干净绕开**，不留垃圾、不误导同伴。

## 为什么 subagent 不是同伴
intercom 的「身份 / 收消息 / 在线发现 / idle 唤醒」四件套全架在**会话级**生命周期钩子与进程注册表上；subagent 走会话内纵向生命周期，四个依赖逐一不满足：它**不触发 SessionStart**（无独立别名、无 self 记录）、不跑 PostToolUse/Stop 钩子（收不到自动注入）、不单独注册 pid（`list` 看不到它）、无独立 channel 连接（收不到唤醒推送）。
- **关键后果**：`send` / `status` 的 `from` 由 server 从进程 sid 自动解析——非 worktree subagent 共用宿主 MCP 进程，会被解析成**宿主别名**。subagent 没有属于自己的 inbox，任何回信都落到**宿主**。
- 一句话：**subagent 至多是宿主的一只"代发口"（单向、回路经宿主闭合），当不了能收能发的独立同伴。**

## 路线 A：要它参与（借宿主身份，只读优先）
派生时把这段守则拼进 Agent 的 `prompt`：
```
你运行在同伴 <宿主别名> 的会话内，本身不是独立同伴。
- send/status 的 from 由 server 自动回填为宿主别名，你无 from 参数可填、也无法自造别名；知悉消息一律归属宿主即可。
- 优先只读：用 list 看在线同伴、query 看广播/inbox 历史获取协作上下文。
- 需要播报时，send 的 message 末尾注明 "(via subagent)"；任何回信只有宿主会话收得到。
- 不要调 status 覆盖宿主状态，除非你确实代表宿主在做这件事（status 原子覆盖只留最新，会冲掉宿主真实状态）。
```
适用：长任务里子代理定期播报进度、或查"谁认领了哪段代码"再把决定交回宿主发。

## 路线 B：要它绕开（完全不碰 intercom）
三选一，按彻底程度：
1. **不授予工具（最常用）**：用工具集不含 `mcp__plugin_intercom_chat__*` 的 `subagent_type`（如 `Explore`）。调不到，零干扰。
2. **worktree 隔离（最彻底）**：`isolation: "worktree"` → 解析到不同 `.claude` 锚点、落在另一个 intercom 空间，自动断开。
3. **prompt 明令**：通用 agent 也想用但只读——禁止 `send` / `status`，只允许 `list` / `query`。

## 硬红线（踩了留垃圾 / 误导）
- **绝不让 subagent 用新别名 `send`**：该别名无 self 记录 / 心跳 / pid → 同伴 `list` 看不到、回信进**死信箱无人读**，且死会话 GC 照顾不到，成游离残留。
- **不让 subagent 武装单例标记 / 抢宿主本地标记**：唤醒契约面向交互会话经 channel 推送，subagent 无独立 channel 连接，武装无意义还可能抢宿主。
- **要并发独立同伴，就开真正的交互会话**，别让 subagent 伪装横向同伴。

## 何时根本别用 intercom：改走 Workflow（推荐默认）
若你只是想让 parent ↔ subagent 之间传数据、或把多个子结果串接，**别硬塞 intercom**——用 Claude Code 既有的一等通道：父→子用 Agent 的 `prompt` / `SendMessage`，子→父用 subagent 的**最终消息即返回值**（可加 `schema` 强约束结构），跨子协调用 **Workflow** 脚本（`pipeline` / `parallel` 把 A 的输出喂给 B）。这覆盖约 90% 的需求，零新失败面。只有"并发兄弟在运行途中需对彼此实时反应、且数据流无法预先编排"这种窄场景才另当别论（见 docs/SUBAGENT.md §3 方案 B）。
