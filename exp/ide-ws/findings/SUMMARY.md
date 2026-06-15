# 步骤 2：E（IDE-WS）真外部唤醒 — 终裁（DEAD）

> 目标：判定能否经本地 IDE WebSocket（`127.0.0.1:56969`，带 authToken）从**外部**注入 prompt
> 并触发回合，从而唤醒任意运行中的 idle 邻居会话，且不占后台 slot。
> 结论：**不可行。** 证据如下（源码偏移见 `findings/0x-*.txt`，仅本地）。

## 1. IDE WS 的方向：agent 是客户端，扩展是服务端
- `:56969` / `:34227` 两个监听端口均由 **VSCode 扩展宿主** 托管（`ps` → `~/.vscode-server/.../node`），
  非 claude agent 进程。
- agent 侧代码 `_.client.setNotificationHandler(...)`（offset 244799675）→ **agent 作为 MCP 客户端**接收 IDE 通知。
- ∴ 通知方向 IDE（服务端）→ agent（客户端）。**外部进程无法往 agent 已建立的客户端连接里推送通知。**

## 2. 唯一的 IDE→agent 注入 `at_mentioned` 只填输入框、不触发回合
- schema（offset 244799675）：`{method:"at_mentioned", params:{filePath,lineStart?,lineEnd?}}`。
- handler（offset 245025869）：构造 `@路径#L行号` 字符串后调用 `lz(S8)` / `L("prompt")`——
  **把文本插入 prompt 输入缓冲**，等价于"替用户在输入框里敲了 @mention"，**不提交、不触发 assistant 回合**。
- ∴ 即便能发，也只是预填上下文，**唤不醒** idle 会话去处理。

## 3. SDK 控制协议：真实存在，但够不着任意会话
- `control_request`×79 / `control_response`×143 / `user_message`×37 / `can_use_tool`×47 / `control_cancel_request`×27。
- 这是 Agent SDK 的双向控制协议：父程序可向**自己 SDK 启动**的 claude 子进程流式注入 `user_message` → 触发回合（真唤醒）。
- 但控制通道走**父子进程间的 stdio**；任意独立的交互式/原生面板邻居会话**不**对外暴露此通道，
  外部进程无连接点。原生 VSCode 面板会话即由扩展经 stdio 控制协议驱动——**扩展持有 stdio，外部不持有**。

## 4. 综合结论
**不存在"从外部把 prompt 注入并触发回合到任意运行中 idle 会话"的本地通道。**
- IDE WS：方向不可注入 + 唯一注入点只填输入框不触发回合。
- SDK 控制协议：仅对"自己 SDK 启动并持有 stdio"的会话有效，非任意邻居会话。
- 早先 notify-mechanism 的 origin schema 也已表明：本地可产生的唤醒 kind 只有 `task-notification`（后台任务）
  与 `auto-continuation`（loop）；`peer/coordinator/channel` 服务端门控。

→ **唤醒任意 idle 交互会话，只能由会话自己武装的机制完成**（A=后台任务 watcher / B=loop）。
  **方法 A 已落地（commit 939be05），是正确且实质唯一的本地路径。** E 关闭。

## 5. 唯一可能承载"真外部唤醒"的层（非本插件可达）
原生 VSCode 扩展经 stdio 控制协议驱动 agent → **扩展层**理论上可注入 `user_message` 唤醒。
但那是「改/做一个 VSCode 扩展」的产物，**不是 neighbors（hooks + MCP 插件）能触及的层**。若未来要做真外部唤醒，
方向是扩展/SDK 父进程，而非插件。
