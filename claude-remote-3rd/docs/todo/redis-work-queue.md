# TODO — 工作队列换 Redis（lease-reclaim work-queue）

> **状态：已实现（2026-07-03）** ✅ 见 [ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md) + 端口契约 [work-queue/contract.md](../../rc-bridge/engine/work-queue/contract.md)。落地为 `rc-bridge/engine/work-queue/`（memory 默认 + redis opt-in），下文为当初的评估记录，保留溯源。
> 类别：并发 + 数据结构 · 优先级：⭐⭐⭐（价值/风险比最高）
> 涉及文件（实际落地）：[rc-bridge/engine/work-queue/](../../rc-bridge/engine/work-queue/)（memory.mjs/redis.mjs/index.mjs/contract.md）· [rc-bridge/redis/conn.mjs](../../rc-bridge/redis/conn.mjs) · [rc-bridge/vendor/bun-redis-compat/](../../rc-bridge/vendor/bun-redis-compat/) · [rc-bridge/engine/index.mjs](../../rc-bridge/engine/index.mjs)

## 现状

`createWorkQueue()` 是一个 **lease-reclaim 队列**，纯进程内结构：

- `queued = []`（FIFO 数组），`claimed = new Map()`（id → `{item, leaseUntil}`）；
- 原语：`enqueue` / `claim(leaseMs, now)` / `heartbeat(id, leaseMs, now)` / `ack(id)` / `reclaim(now)` / `snapshot` / `restore`；
- `reclaim(now)`：**遍历整个 `claimed` Map**，把 `leaseUntil <= now` 的项搬回队首（worker 死了不丢工作）；
- 持久化：[engine/index.mjs:12](../../rc-bridge/engine/index.mjs#L12) `persistQueue()` 每次变更都 `queue.snapshot()` 塞进 state 再整树 `save()`；
- lease 心跳：[orchestrator.mjs:85](../../rc-bridge/broker/orchestrator.mjs#L85) broker 用 `setInterval` 定期 `heartbeat` 续租。

这套语义（enqueue / claim-under-lease / heartbeat / ack / reclaim）**正是 Redis 的教科书场景**。

## 何时才值得做（触发条件）

- 想跑**多个 broker / API 进程**从同一队列取工作（水平扩展、或 API 与 broker 分进程部署）；
- 或队列规模大到「每次变更整树 JSON 落盘」和「reclaim 全扫」成为瓶颈。

若永远单进程单 broker，现状够用，**不必做**。

## Redis 方案

### 数据结构映射

| 现状 | Redis | 说明 |
|---|---|---|
| `queued[]` FIFO | `LIST`（`LPUSH` + `RPOPLPUSH`）**或** `Stream` + consumer group | Stream 的 consumer group 自带 pending-list / claim / ack 语义，几乎白送整套 lease 模型 |
| `claimed` Map 的 `leaseUntil` | `ZSET`，member=id、score=`leaseUntil` | reclaim 从 O(n) 全扫 → `ZRANGEBYSCORE 0 now` 的 O(log n + m) |
| `claim` / `reclaim` | 单条 **Lua** | 多进程竞态由 Redis 单线程仲裁，杜绝两 broker 抢同一 item |
| `snapshot`/`restore` | 去掉 | Redis 本身即持久层（AOF/RDB），不再需要整树 JSON |

**两条路线，二选一**：

1. **List + ZSET 手搓 lease**：`claim` = Lua 里 `RPOPLPUSH queued→processing` + `ZADD leases leaseUntil id`；`reclaim` = Lua 里 `ZRANGEBYSCORE leases 0 now` 逐个搬回 `queued` + `ZREM`。控制力强、语义显式。
2. **Redis Stream + consumer group**：`XADD` 入队、`XREADGROUP` claim、`XACK` 完成、`XAUTOCLAIM`/`XPENDING` 做 reclaim（min-idle-time ≈ lease）。代码更少，但 lease 语义被 Stream 的 idle-time 模型固定，`reclaim_older_than_ms` 需映射到 min-idle。

## 收益

- **多进程共享一条队列** → 真正水平扩展；
- worker 崩溃后的 reclaim **跨进程可见**（现在崩在别的进程根本看不到）；
- reclaim 复杂度 O(n)→O(log n + m)；
- 去掉「每次变更整树 stringify 落盘」的写放大。

## 代价与风险

- `snapshot`/`restore` 契约要重写；上层 [engine/index.mjs](../../rc-bridge/engine/index.mjs) 的 `persistQueue` 语义变化；
- `reclaim_older_than_ms` 语义要精确映射到 ZSET score / Stream min-idle；
- 现有测试 [work-queue.test.mjs](../../rc-bridge/engine/work-queue.test.mjs) 全部要改（原语从同步纯函数变异步、带 IO）；
- 引入 Redis 部署依赖（本地/CI 需起 redis 或用 bun 原生 client 连本地实例）。

## 工作量估计（粗）

中等。原语本身不难（~1 天），但异步化波及 engine/index、orchestrator、全套测试，且要选路线（手搓 vs Stream）。真正成本在「把整条 rc-bridge 从同步内存队列迁到异步 Redis」的连锁改动 + 契约测试重写。

## 决策待定项（用户拍板）

1. 目标是**多进程水平扩展**，还是只想去掉全量落盘？（后者用 [redis-engine-store-kv.md](redis-engine-store-kv.md) 更轻）
2. 路线选 **List+ZSET 手搓** 还是 **Stream consumer group**？
3. 是否接受 rc-bridge 引入 Redis 运行时依赖？

## 参考

- intercom 的 `MessageStore`/`streambase` 流四原语 + 单 Lua 原子 claim（[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.1/§5.3）——现成的「Redis 上做 claim-once 队列」范式。
