# TODO — SSE 事件扇出换 Redis（跨进程 fan-out + 重连回放）

> 状态：待评估 · 类别：并发 · 优先级：⭐⭐⭐
> 涉及文件：[managed-agents-api/routes/server.ts](../../managed-agents-api/routes/server.ts)（`makeSink` / `subscribers` / `live`）· [managed-agents-api/core/sse.ts](../../managed-agents-api/core/sse.ts) · [managed-agents-api/core/store.ts](../../managed-agents-api/core/store.ts)（`appendEvent`/`listEvents`）

## 现状

每个会话有一个 `subscribers: Set<(e: MaEvent) => void>`（[server.ts:271](../../managed-agents-api/routes/server.ts#L271)）。统一事件汇 `makeSink`（[server.ts:273](../../managed-agents-api/routes/server.ts#L273)）做三件事：持久化（`store.appendEvent`）、推进 session.status、然后 `for (const s of subscribers) s(e)` **只发给本进程内**连着这个会话的 SSE 客户端。

- `live` Map、`idleTimers` Map 同样进程内（[server.ts:55/72](../../managed-agents-api/routes/server.ts#L55)）；
- 事件持久化在 SQLite（[store.ts:121](../../managed-agents-api/core/store.ts#L121) `appendEvent`，PK `(sid, seq)`），可分页 `listEvents`；
- **实时推送**（`subscribers`）与**历史回放**（SQLite 分页）是**两套独立路径**。

## 问题

一旦 managed-agents-api 起多副本（负载均衡 / 水平扩展），连到进程 B 的 SSE 客户端**收不到进程 A 产生的事件**——`subscribers` 是进程本地集合。这是水平扩展的硬阻断点。

## 何时才值得做（触发条件）

- 想让 managed-agents-api **多副本**部署，且 SSE 客户端可能连到任一副本；
- 或想把「实时推送」与「断线重连回放（`Last-Event-ID`）」统一成一条路径。

单副本部署下，现状（进程内 Set + SQLite 回放）完全够用，**不必做**。

## Redis 方案

### 数据结构映射

| 现状 | Redis | 说明 |
|---|---|---|
| `store.appendEvent` → SQLite `(sid,seq)` | per-session `Stream`：`XADD ma:events:<sid> * ...` | Stream id 天然单调、带序，取代手算 seq |
| `subscribers: Set<fn>` 进程内扇出 | SSE handler `XREAD BLOCK` 消费 Stream **或** `PSUBSCRIBE` | 跨进程：任一副本 XADD，所有副本的订阅者都读得到 |
| SSE 重连 `Last-Event-ID` 回放 | `XRANGE <sid> <last-id> +` | **实时与回放统一**：客户端带上次 id，先 XRANGE 补历史再 XREAD BLOCK 续读，无缝 |
| 事件保留 | Stream `MAXLEN ~ N` / 定期 `XTRIM` | 需定义 retention 策略 |

**推荐 Stream 而非纯 pubsub**：pubsub 是「不在线就丢」，Stream 持久 + 可回放，正好覆盖 SSE 断线重连；`makeSink` 里 status 推进逻辑保持不变，只把「写 SQLite + 本地扇出」替换成「XADD」，订阅侧改成读 Stream。

## 收益

- managed-agents-api **可多副本**，SSE 事件跨进程送达；
- **实时推送 + 历史回放统一**成一条 Stream 游标路径（现在是 SQLite 分页 + 进程内 Set 两套）；
- `Last-Event-ID` 重连回放天然由 Stream id 提供。

## 代价与风险

- events 目前 SQLite 已 **durable**（WAL + synchronous=NORMAL，见 [store.ts](../../managed-agents-api/core/store.ts) 注释 ADR-023）；改 Stream 要重新定义 durability + retention（`MAXLEN`），否则可能丢历史；
- `listEvents` 的分页语义（LIMIT/OFFSET，[store.ts:128](../../managed-agents-api/core/store.ts#L128)）要映射到 `XRANGE`/`XREVRANGE` + count；
- 现有 SSE/store 测试（[test/sse.test.ts](../../managed-agents-api/test/sse.test.ts)、[test/store.events.test.ts](../../managed-agents-api/test/store.events.test.ts)）要改；
- `live`/`idleTimers` 的会话归属仍是进程本地——多副本下**这一项不解决会话生命周期**，需配合 [redis-session-lifecycle.md](redis-session-lifecycle.md) 才完整。

## 工作量估计（粗）

中等。`makeSink` 与 SSE handler 是改造核心，范围相对聚焦（不像工作队列牵连整条 rc-bridge）。主要成本在 durability/retention 决策 + 分页语义映射 + 测试重写。

## 决策待定项（用户拍板）

1. 是否确实要 managed-agents-api 多副本？（否则不做）
2. event 用 **Redis Stream 做真源**，还是 **SQLite 仍真源、Redis 仅做扇出**（双写，复杂但保留 SQLite durability）？
3. Stream retention（`MAXLEN`）多大？会话事件史保留多久？

## 参考

- intercom 用 keyspace 通知触发 channel 推送泵 + 短轮询兜底做实时投递（[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §8）；其 `_order = 全局 INCR seq` 单调全序（§5.2）可借鉴给事件排序。
- 若与 [redis-session-lifecycle.md](redis-session-lifecycle.md) 一起做，多副本才真正闭环。
