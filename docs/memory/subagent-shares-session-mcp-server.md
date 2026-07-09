---
name: subagent-shares-session-mcp-server
description: Task 子代理与主会话共享同一 session 级 stdio MCP server 进程+内存态(实测);影响任何依赖 per-session 内存的 MCP 设计;推论:一进程一 stdout 绑顶层→server channel-push 只到会话顶层、子代理收不到自己的 push(设计 channel-push 特性须据此收窄)
metadata: 
  node_type: memory
  type: reference
  originSessionId: 223a3fb1-86f4-478f-ad0c-6a1e667cacbe
---

**Task 工具派生的 subagent 与主会话共享同一个 session 级 stdio MCP server 进程实例及其进程内存**(如内存 Map)。2026-07-07 实测确认(neighbors 仓 `exp/mcp-shared-instance-probe/`,零成本探针经 headless `claude -p` 跑「主 `probe_set` → 派 subagent `probe_get`」):主与 subagent 同 `instanceId`+同 `pid`、subagent 读到主写入的值、整会话只 spawn 1 个 server 进程(instances.log 1 行),2/2 可复现。

**含义 / 何时用:** 任何「per-session MCP server 持有内存态、想让 subagent 续用」的设计成立——典型即 codex-subagent §5 `codex-driver` 上下文隔离面:driver subagent 与主会话共享 `handleId→handle` Map,一次派发开的 handle 跨派发存活,传 `handleId` 即续同一 codex 线程(近零成本)。反面:别指望不同 `claude` 会话之间共享(那是 per-session spawn、各自独立;见 [[channels-always-available-patched]] 一族关于 CC 给 stdio MCP server per-session spawn、不发会话身份的结论——本条补齐「同会话内主↔Task 子代理」这一格)。

**同一根事实的 push-routing 推论(2026-07-10 真机实证):** 「一进程一 stdout、`connect` 绑会话顶层」意味着 server 经 `notifications/claude/channel` 的推送**只落会话顶层上下文**;因主↔Task 子代理**共享同一 server 进程、子代理无自己的 MCP 传输**,从**子代理内**触发的 push 也落**顶层主会话**、子代理自己**收不到**。含义:**任何 server-initiated push / channel 唤醒只对「会话顶层直驱」有效,子代理拿不到属于自己的 push**——设计 channel-push 特性时必须据此收窄(codex-subagent push 因此只对内联直驱开、driver/delegate 关)。实证:codex-driver 子代理触发的 turn-completed nudge 落顶层、子代理 `saw_nudge=no`。该知识已落每个用 `claude/channel` 的插件文档(intercom `docs/SUBAGENT.md §2.1` + `ARCHITECTURE.md §8`、codex-subagent `docs/ARCHITECTURE.md §4`)。与 [[channel-over-http-and-ownership-modes]]「CC 不给 stdio MCP server 发会话身份、per-session spawn 一进程一身份」同源——都根于「MCP server 进程 ↔ 会话/传输」的绑定关系。

**边界(未专测但既有 harness 行为):** 标准 Task 是一次性请求→应答,无法向**运行中**的 subagent 注入新指令;要跨派发再 steer 靠「持久 handle 重新派发」这条现成回退。

详见 PoC 文档 `exp/mcp-shared-instance-probe/README.md`(判据/证据表/协议)。ROADMAP §5 已据此标「前提验证 YES、下一步建 driver 面」。
