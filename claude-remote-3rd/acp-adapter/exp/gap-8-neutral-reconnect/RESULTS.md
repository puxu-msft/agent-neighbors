# POC — gap-8 neutral-client reconnect under `loadSession: true`

> 文档约定：英文一段 + 中文一段交叉双语(用户母语中文)。代码标识符保持英文。

## Question / 问题

Now that the agent advertises `agentCapabilities.loadSession: true` (gap 8), could a NEUTRAL client be
harmed on reconnect — forced into a `session/load` it can't handle? The decision was to POC, not guess,
then accept-vs-guard.

既然 agent 广告了 `agentCapabilities.loadSession: true`(gap 8),neutral 客户端重连时会不会被坑 —— 被迫进入一个它处理不了的 `session/load`?既定决策是先 POC、别猜,再定「接受还是加护栏」。

## Key ACP fact / 关键 ACP 事实

`session/load` is **client-initiated**. The agent never pushes it; a client calls it ONLY if it
chooses to (a session-aware client reconnecting to a persisted id). A neutral client that doesn't
track sessions simply never calls it. So advertising the capability is a pure OFFER — there is nothing
to "guard"; the only obligation is that the handler behaves correctly WHEN called.

`session/load` 是**客户端发起**的。agent 从不主动推它;客户端只在自己选择时才调(一个会话感知的客户端重连到持久 id)。不追踪会话的 neutral 客户端根本不会调它。所以广告这个能力纯粹是个**邀约** —— 没有什么要「护」的;唯一义务是被调时 handler 行为正确。

## Method / 方法

In-process over a REAL ACP connection (`serve()` + `ClientSideConnection` + linked byte pipes), with a
fake SDK so no live `claude` is needed. Two scenarios:

在**真实** ACP 连接上做进程内实验(`serve()` + `ClientSideConnection` + 对接的字节管道),用 fake SDK,无需 live `claude`。两个场景:

- **Scenario A — neutral client:** `initialize` + `newSession` only, never calls `session/load`.
- **Scenario B — reconnecting client:** also calls `session/load(prior id)`.

Re-runnable: `bun exp/gap-8-neutral-reconnect/poc.ts` (from `claude-remote-3rd/acp-adapter/`).

可复跑:`bun exp/gap-8-neutral-reconnect/poc.ts`(在 `claude-remote-3rd/acp-adapter/` 下)。

## Result / 结果

```
agentCapabilities.loadSession = true
Scenario A (neutral, no load): session/update notifications received = 0   (unaffected)
Scenario B (reconnect + session/load): replayed kinds = ["user_message_chunk","agent_message_chunk"]
=> neutral unaffected: true ; reconnect got user turn: true ; got assistant turn: true
```

- **Scenario A:** the neutral client received **zero** `session/update` notifications — advertising
  `loadSession:true` had no effect on it whatsoever.
- **Scenario B:** the reconnecting client called `session/load` and received the replayed transcript
  (`user_message_chunk` for the past prompt + `agent_message_chunk` for the past reply) over the real
  ACP wire.

- **场景 A:** neutral 客户端收到**零**条 `session/update` 通知 —— 广告 `loadSession:true` 对它毫无影响。
- **场景 B:** 重连客户端调了 `session/load`,在真实 ACP 线上收到了回放的 transcript(过去 prompt 的 `user_message_chunk` + 过去回复的 `agent_message_chunk`)。

## Conclusion / 结论

**`loadSession: true` is SAFE to advertise — DECISION: accept (no guard needed).** It is
client-initiated and purely opt-in: a neutral client that never calls it sees nothing, and the handler
replays correctly when a session-aware client does call it (validated end-to-end over a real ACP
connection, not just the manager unit tests).

**广告 `loadSession: true` 是安全的 —— 决策:接受(无需护栏)。** 它客户端发起、纯 opt-in:不调它的 neutral 客户端什么都看不到,而会话感知的客户端调它时 handler 正确回放(在真实 ACP 连接上端到端验证过,不只是 manager 单测)。
