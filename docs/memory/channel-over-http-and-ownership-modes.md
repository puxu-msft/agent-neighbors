---
name: channel-over-http-and-ownership-modes
description: "neighbors http daemon 模式调研结论——CC 不给 HTTP MCP server 发会话身份(实测),neighbors 身份全靠 process.env.CLAUDE_CODE_SESSION_ID,故 http daemon 架构上不成立;stdio per-session + 断开自退是唯一可行且正确的架构"
metadata: 
  node_type: memory
  type: project
  originSessionId: 659585d3-80ac-4454-8e9d-84b63be55fea
---

调研「neighbors 是否该提供 stdio(client-owned)与 http(self-owned daemon)两种 ownership 模式」的结论(真 CC + HTTP MCP probe 实测,非文档假设):

- **stdio MCP server 必须在客户端断开时自退**:实证(真 SDK + socket + 客户端进程 SIGKILL)SDK `StdioServerTransport` 不监听 stdin EOF、channel 的 `fs.watch`/tick 又钉住事件循环 → CC 断开后 server 不退、被 WSL `/init` 收养长期空转、历次会话累积(真机曾达数十孤儿)。修复 `mcp/_exit-on-disconnect.mjs`:挂 `process.stdin` end/close/error + `transport.onclose` → `process.exit(0)`(node+bun ~400-600ms 自退;真实进程死必触发,in-process `socket.destroy()` 的 RST 是测试假象、非生产路径)。仅 stdio(client-owned)挂此;http daemon 不挂。

- **channel 推送(`notifications/claude/channel`)经 HTTP MCP 的两关 linchpin**(搭 `StreamableHTTPServerTransport` probe、加 `claude mcp add --transport http`、真 CC 重载观察):
  - **活跃注入:YES** —— CC 把 HTTP MCP server 的 channel 推送注入会话 `<channel>`(重复推重复现)。
  - **唤醒 idle:NO** —— probe 推 6 次、idle 会话几小时没醒。与 notify-mechanism 逆向一致:channel 不唤醒 idle,idle 唤醒靠服务端 CCR 注入或本地 `watcher + task-notification`(见 `exp/notify-mechanism/findings/`)。

- **结论:http self-owned daemon 模式架构上不成立(硬证据,非权衡)。** 决定性 blocker = **CC 不给 HTTP MCP server 发会话身份**(in-session 实测:probe 打印每个请求 headers/body,initialize 无任何 CC 会话标识,后续只有传输层 `mcp-session-id`=probe 自己 `randomUUID` 生成的连接令牌,全程 grep `CLAUDE_CODE_SESSION_ID`/真 sid 零命中)。而 neighbors 身份**唯一来源** = `lib/waits.mjs:sessionId() = process.env.CLAUDE_CODE_SESSION_ID`(CC spawn stdio server 时注入进程 env;一进程一身份),每个 handler(send/list/query/lock/status)+ channel 推送目标都靠它。一个共享 daemon 服务 N 会话,`process.env` 只有一个值、且 CC 不经 HTTP 发身份 → **daemon 根本不知道每条连接是哪个会话/alias** → 认不出调用者、channel 推送无法路由。加上 idle-wake=NO,两条独立硬约束钉死 http 模式。次要(即便身份可解)还有 SPOF + daemon 运维。**stdio per-session + 断开自退**是 neighbors 唯一可行且正确的架构(身份靠 spawn-time env、故障隔离、零运维、无 SPOF)。除非 CC 将来给 HTTP MCP 加 per-connection 会话身份机制,否则 http daemon 免谈。关联 [[cc-plugin-runtime-deps]]。
