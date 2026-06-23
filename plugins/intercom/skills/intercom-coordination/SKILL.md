---
name: intercom-coordination
description: Coordinate work with other concurrent Claude Code sessions in the same repository using the intercom plugin. Use this when you receive an injected message from another peer, when the user mentions another session/agent/worktree, or before starting substantial work that could overlap with parallel sessions — call list to see who is online, and status / send to coordinate. Skip for ordinary solo tasks.
allowed-tools: mcp__plugin_intercom_chat__send, mcp__plugin_intercom_chat__list, mcp__plugin_intercom_chat__status, mcp__plugin_intercom_chat__query, mcp__plugin_intercom_chat__lock, mcp__plugin_intercom_chat__list_rooms, mcp__plugin_intercom_chat__list_room_members, mcp__plugin_intercom_chat__manage_room, mcp__plugin_intercom_chat__update_room_members
---

# 与项目内其他 Claude 会话协作（intercom）

同一仓库可能有多个 Claude Code 会话并行工作。用 intercom MCP 工具协调，避免重复劳动与冲突。

你的别名在会话启动时分配（上下文中："你是同伴 **X**"）。下列调用中的 `as` 等视角参数填这个别名（`from` 由服务器自动解析、无需自填）。

> **身份输入**：凡填「同伴」的位置（`send` 的 `to`、`query` 的 `as`/`sender`、`lock` 的 `to`、`list_rooms` 的 `as`、成员增删）都既可填**同伴别名**，也可填其**会话 sid**，并可选加 `@` 前缀（如 `@amber-fox`）。未知身份（既非在线别名也非已知 sid）会报错。

## 何时用
- 你收到了来自其他同伴的注入消息（需要协调/回应时）。
- 用户提到另一个会话 / 代理 / worktree。
- 你将开始可能与并行会话重叠的实质性工作。
- 普通独立任务无需使用。

## 怎么用
1. **报告并维护状态（诚实、及时）**：开工非琐碎任务时 `status({ from: "<你的别名>", text: "<你在做什么>" })`。**状态是给同伴看的实况，任务一旦变化就更新**：转向新任务就改成新方向；完成或交接就写明（含结论/提交号，别把已完成的留成"进行中"）；会话收尾下线时注明。若之前写过头了，如实更正——宁可朴素诚实，不要过时或夸大。
2. **查重**：动手前 `list()` 看一站式态势——在线同伴及其当前任务（附状态新鲜度，如“5 分钟前”——过时状态可据此判断是否仍准）、当前活动资源锁（持有者/存活态/订阅者，无锁则不显示）、我已加入的房间（含项目室）；呈现时排除你自己；据此避免重复劳动。
3. **协调/交接/请求审查**：`send({ from: "<你的别名>", to: "<某同伴别名>" 或 "broadcast", body: "<内容>" })`。点对点填别名，群发填 `"broadcast"`。回复某条具体消息时，把它的 `#编号`（query/注入里每条前缀的 `#xxxxxx`）填入 `reply_to`，让对方看清线程。
4. **查历史**：`query({ channel: "broadcast"|"inbox", as: "<别名，留空=自己>" })` 查广播或私信近期消息（可加 sender/unanswered/contains/before/after/offset/limit 过滤与分页）。

## 区段锁（避免改同一文件）
要编辑可能与并行会话重叠的资源时，先认领一个 advisory 协作锁。**锁目标二选一**：`path`（仓库相对路径前缀，重叠前缀级联冲突，如 `src/auth` 与 `src/auth/login` 冲突）或 `op`（扁平操作名，仅同名冲突、不级联，如 `op: "deploy"`）；两命名空间互不冲突。持有者别名由服务器从会话解析，无需自填 `from`。
- **认领**：`lock({ action: "acquire", path: "<路径前缀>" })`（或 `op: "<名>"`）—— 返回 **✅** 才表示你持有、可进入；**❌** 表示被他人持有。被占时加 `wait: true`：登记订阅 + 自动等待，区段释放/交接时唤醒你。
- **释放**：编辑完尽快 `lock({ action: "release", path: "..." })`。可选 `notify`：`"all"`（默认，所有等待者唤醒重抢）/ `"one"`（把锁**原子交接**给一个订阅者，可加 `to: "<别名>"` 指定，否则按 FIFO；被交接者唤醒时已持有、无需重抢）。
- **订阅/取消**：`lock({ action: "subscribe", path: "..." })` 登记等待（被占时也可只订阅不抢）；`action: "unsubscribe"` 取消。
- **查看**：`list()` 的「活动资源锁」区块列出活动锁、持有者、存活态与订阅者（只读，无锁时不显示该区块；活动锁查看已并入 `list`，不再有独立的 `lock_list` 工具）。

## 礼仪
仅在消息确实需要你行动或回应时才回信；不要为了确认而回信，以免无意义往返（ping-pong）。收到的同伴消息会在你工作过程中自动注入，相关时再处理。
