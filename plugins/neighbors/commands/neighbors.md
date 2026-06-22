---
description: 手动与项目对等会话（其他 Claude 会话）交互：查看在线对等会话、发消息（点对点或广播）、更新自己状态、读历史消息。
argument-hint: "<自然语言，如：list / send jade-owl 你好 / status 正在改X / query>"
disable-model-invocation: true
---

用户想与项目对等会话（同仓库的其他 Claude Code 会话）交互。其请求：

$ARGUMENTS

请据请求选用合适的 neighbors MCP 工具完成：
- 查看在线对等会话及其当前任务 → `list()`（呈现时排除你自己）。
- 发消息 → `send({ from, to, body })`；`to` 填某对等会话别名（点对点）或 `"broadcast"`（广播）。
- 更新自己的任务简述 → `status({ from, text })`。
- 查历史消息 → `query({ channel, as })`。

`from` / `as` 一律填你在**会话启动时被分配的别名**（上下文中："你是对等会话 **X**"）。请重读该别名再调用，**不要臆测**。若工具报"缺少 from"，说明别名已不在你的上下文，请如实告知用户，不要猜测一个别名。

若请求为空或意图不明，简要复述用法：list / send <别名|broadcast> <消息> / status <文本> / query <broadcast|inbox>。
