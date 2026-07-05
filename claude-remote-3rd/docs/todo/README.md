# TODO — Redis 引入候选点索引

本目录收集 `claude-remote-3rd` 中**可能**引入 Redis（做并发 / 数据结构 / 持久化优化）的独立候选项。每个候选是一份 `<item>.md`，用户逐项评估**是否值得做**后再决定落地。

> 状态：以下为**待评估**候选（未决策、未实现）。已实现的候选**移出本清单**、其权威记录转入 `docs/decisions/`（见下「已实现（已移出）」）。这里只描述「现状 + Redis 能带来什么 + 代价 + 何时才值得」，不构成实施承诺。

## 背景定性

三根支柱的状态层当前**基本是单进程 in-memory 结构 + 文件/SQLite 持久化，跨进程共享仅工作队列（已 opt-in Redis）**。源码里自陈 "not built for scale" / "preliminary-mature"。因此：**引入 Redis 的价值只在「要做多进程 / 多节点 / 水平扩展」时才兑现**；纯单机学习态，现有实现已够用。评估每一项时，第一问都应是：「我到底要不要多进程/多节点？」

## 已实现（已移出本清单）

- **工作队列 → Redis**（原 `redis-work-queue.md`，已删）：rc-bridge 的 lease-reclaim 工作队列做成可插拔端口，opt-in Redis（List + ZSET + Lua），内存仍默认。权威记录 [ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md) + 端口契约 [work-queue/contract.md](../../rc-bridge/engine/work-queue/contract.md)。**产出可复用的 in-repo Redis 基础设施** [rc-bridge/redis/conn.mjs](../../rc-bridge/redis/conn.mjs) + [vendor/bun-redis-compat](../../rc-bridge/vendor/bun-redis-compat/)，下面几项若落地可直接复用。
- **SSE 实时事件 → Redis**（原 `redis-sse-event-fanout.md`，已删）：managed-agents 的 SSE 实时事件迁到 per-session Redis Stream（跨副本扇出 + 经 relay 跨副本订阅 + `Last-Event-ID` 重连），SQLite 仍是耐久归档。opt-in `MA_REDIS_URL`。权威记录 [ADR-025](../decisions/2026-07-03-managed-agents-api-redis-sse.md) + 契约 [events/contract.md](../../managed-agents-api/events/contract.md)。产出 [shared/redis/conn.mjs](../../shared/redis/conn.mjs) + [shared/vendor/bun-redis-compat](../../shared/vendor/bun-redis-compat/)。**剩下的一半（会话归属）见下 session-lifecycle**。
- **engine store 耐久平价 → SQLite（非 Redis）**（原 `engine-store-durability.md`，已删）：rc-bridge engine store 从整块 `engine-state.json` 迁到嵌入式 SQLite，**session/notification 持久化从机会性变确定性**（原本只在不相关的 `save()` 时刷盘）；旧文件无损一次性导入。**Redis 候选被否**（单实例 catalog 天然单写者，Redis 跨进程性无用且违 ADR-023/024 单机北极星），照 ADR-023 的 MA store 范式做 SQLite。权威记录 [ADR-026](../decisions/2026-07-04-rc-bridge-sqlite-engine-store.md)。

## 候选清单（待评估，按价值/风险比排序）

| 优先级 | 候选 | 类别 | 一句话 |
|---|---|---|---|
| ⭐⭐ (部分) | [redis-session-lifecycle.md](redis-session-lifecycle.md) | 并发 | 多副本会话归属/路由——**单实例不做**；「实时状态→Redis」的一半已落地为**实时会话注册表** `ma:sess`+`ma:node`（[ADR-025 追补](../decisions/2026-07-03-managed-agents-api-redis-sse.md)）。剩余多副本归属仅在真要多副本时做 |

## 明确不建议动（已评估否决）

- **ccr-ingress**（transport / driver / spawn）：per-worker 数据面，状态随连接生命周期，无共享队列/目录，引入 Redis 无收益。
- **managed-agents-api 的 catalog 缓存 + SQLite**（[core/store.ts](../../managed-agents-api/core/store.ts)）：SQLite(WAL) 已是成熟单节点方案；只有确实要跨节点共享 catalog 才需换 Redis，否则纯属复杂度上升。

## 可复用经验

姊妹项目 **intercom（`plugins/intercom/`）** 刚完整做过一次「FS 后端整体换 Redis」，其 [docs/ARCHITECTURE.md](../../../plugins/intercom/docs/ARCHITECTURE.md) §5 沉淀了直接可搬的模式：bun 原生 `Bun.RedisClient` + node `@redis/client` 双 runtime shim、`_order = 全局 INCR seq` 单调全序、单 Lua 多键原子、keyspace 通知触发实时 pump + 短轮询兜底、hash-tag 单 slot 约束。每份候选文档的「参考」里会指回对应经验点。
