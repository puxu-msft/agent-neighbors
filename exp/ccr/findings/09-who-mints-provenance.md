# provenance 的「合法铸造方」—— 谁能设 origin、from 谁、to 谁

> 接 findings/04/05(worker 入站把 wire origin 全封死 void 0)的姊妹篇:那么 origin 到底**谁有权设、怎么设**?
> 答案:**唯一合法铸造方是内置 `SendMessageTool`,从发送方的可信 agentId 上下文铸造,绝不读任何输入数据。**

## 铸造点:`SendMessageTool.call()`(offset 223883222)

```js
async call(e, t, n, r) {                               // e=工具入参(含 e.to / e.message);t=可信工具调用上下文
  let o = t.agentId,                                   // ← 发送方 agentId:harness 盖在调用方 agent 的上下文 t 上,NOT from e
      s = o ? UVa(t, o) : void 0,                      // ← 发送方"名字":经 UVa 查注册表(见下)
      i = (o !== void 0 && s !== void 0)
            ? { kind:"peer", from:s, senderTaskId:o }   // 有 agentId ⇒ peer(from=发送方名、senderTaskId=发送方 task)
            : { kind:"coordinator" };                   // 无 agentId ⇒ coordinator(顶层主循环)
  ...
  if (e.to === hY) { ...                                // e.to = 收件方("main" 哨兵 hY 或具名 agent)
    return o_({ mode:"prompt", value:a, priority:"next", origin:i, isMeta:!0, ... }) }  // 把带 origin 的消息塞进收件方队列
}
```

`UVa(e,t)`(offset 223874989)把 agentId 解析成名字:依次查 `agentNameRegistry` → `tasks[t].agentType` → `tasks[t].identity.agentName` → `agentContext.agentName`。**全是进程内可信注册表,不碰 wire/输入。**

## 答:谁能设、from 谁、to 谁

| 维度 | 答案 |
|---|---|
| **谁能设 origin** | **只有 harness 自己**,当某 agent 调用内置 `SendMessage` 工具时,在 `call()` 里据**发送方的 agentId**(可信上下文 `t.agentId`、非工具入参)铸造。`senderTaskId` 注释原文:*"stamped by the harness from the sending loop, never from tool input"*。 |
| **`peer` 是谁发的** | 一个**有 agentId 的具名子 agent / teammate**(`from`=其注册名,`senderTaskId`=其 task id)。 |
| **`coordinator` 是谁发的** | **顶层主循环**(无 agentId)——即"协调者"对子 agent 说话。 |
| **发给谁(to)** | 工具入参 `e.to`:`hY`(=`main` 哨兵,主对话)或某**具名 agent**(进其 mailbox/队列)。 |

本质:这是 **进程内多 agent 消息**(teammates / Agent 工具 / SendMessage 机制)——同一个 CLI 进程里 agent↔agent 或 agent↔主循环。收件方看到的 peer/coordinator 框架,其 `from` 与发送方的 **harness 指派身份**绑定,**伪造不了**(读的是调用上下文,不是消息)。

## 谁**不能**设(对照)

- **第三方 CCR(wire)**:封死——三条入站路径 origin=void 0(findings/04/05)。
- **第三方 MCP 工具**(如 intercom 插件的 `send`):不能——它是普通 MCP 工具,产出的是 tool_result/注入文本,**不经 `SendMessageTool.call()`**,拿不到原生 peer origin。这正是 neighbors 拿不到原生 peer 框架、只能正文自述的根因。
- **远程客户端 / 用户键入**:不能——origin 只从 `t.agentId` 来。

## 与「无法降级」的关系(回应上一问)

因为 origin **只**由本地 `SendMessage` 从可信 agentId 铸造、wire/输入一律不读:我们(CCR)既不能向上伪造 `human`(冒充用户),也不能向下打标 `peer/coordinator`(降级)。**唯一能产出 peer/coordinator 的是「进程内一个有身份的 agent 主动 SendMessage」**——它天然带正确的 `from`,无从被外部冒充。

## 跨会话 / 云中继的旁注

schema 里 `inbound_origin`("Server-asserted ingest path")/`client_platform`("Injected by CCR ingress")暗示存在**云端跨会话**路径(如 Slack/跨机 teammates),由 Anthropic 后端在 ingress 盖章。但**在数据面 worker 处,这些 wire 字段不被读进结构化 origin**(=void 0,已验)。即:云盖的章用于后端/orchestrator 层的路由/归因,**到不了 worker 的 prompt 渲染**;worker 端能产出 peer/coordinator 框架的,仍只有本地 `SendMessageTool`。

## 推论:CCR 通道 ≠ agent 间消息总线

由上可直接推出(字节佐证:`in-process teammate` / `Found in-process task for` / `Marking in-process fallback as active`;SendMessage 具名收件方经 `getAppState`+`tasks[…]` 进程内投递):

- **进程内 teammate fleet**(常见/已验):peer/coordinator 消息全在**进程内**流转——`SendMessageTool` 据发送方 agentId 铸造 origin、经 `o_({…})` 注入收件 agent 的**进程内队列**(appState/tasks),**不经 CCR / session-ingress wire**。
- **CCR 通道的真实角色**:把**一个**会话连到**它的**控制器(云/orchestrator/冒充者),一会话一条链路、承载该会话的 I/O + 入站控制——**单会话控制器链路,不是 agent 间消息总线**。
- **跨进程 / 跨会话**:存在云端多会话模式(进程内是 fallback),走 session-ingress 家族 + 后端中继(后端盖 server-asserted origin);但**数据面 worker 仍不读 wire origin(=void 0)**,故跨会话 origin 的落地归**控制面 / managed-agents**(olive-hawk 域)。
- **与 neighbors 的连接**:内置进程内 teammate 机制**跨不了独立的本地 CLI 进程**——这正是 neighbors/intercom(跨进程 via Redis/MCP)存在的根因;且它经普通 MCP 工具投递、**拿不到原生 peer origin**。

即:**「多进程 agent 会话」既不靠 CCR 通道互通(CCR 是单会话链路),也不靠内置 teammate 机制(那是进程内的);跨进程要么靠云端后端中继(控制面),要么靠 neighbors 这类第三方跨进程层。**
