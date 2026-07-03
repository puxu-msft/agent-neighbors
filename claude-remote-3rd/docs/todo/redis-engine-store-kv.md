# TODO — engine store 持久化换 Redis（整树全量落盘 → HASH 单键写）

> 状态：待评估 · 类别：持久化 · 优先级：⭐（收益中等，多为「顺带」）
> 涉及文件：[rc-bridge/engine/store.mjs](../../rc-bridge/engine/store.mjs) · [rc-bridge/engine/index.mjs](../../rc-bridge/engine/index.mjs)

## 现状

`createStore(dataDir)` 是**文件背书的整树 JSON**：

- state 形如 `{ environments: {}, sessions: {}, queue: {...} }`；
- `save()`：**整个 state** `JSON.stringify` 写临时文件 + `renameSync` 原子替换（[store.mjs:20](../../rc-bridge/engine/store.mjs#L20)）；
- [engine/index.mjs](../../rc-bridge/engine/index.mjs) **每次 mutation 都调 `save()`**：`registerEnvironment`/`deleteEnvironment`/`persistQueue` 等一律整树落盘；
- 损坏文件：`.corrupt` 旁置后从空开始（[store.mjs:12](../../rc-bridge/engine/store.mjs#L12)）。

注释自陈：「Preliminary-mature: survives restart (ADR-013), not built for scale.」

## 问题

- **写放大**：改一个 environment 也要把整个 state（含所有 session + 整条 queue snapshot）序列化落盘 → O(state) 每写；
- **单写者**：文件 + rename 模型无法跨进程安全并发写（多进程会互相覆盖）。

## 何时才值得做（触发条件）

- state 长大到「每次变更整树 stringify」成为 CPU/IO 瓶颈；
- **或**想让 rc-bridge 多进程共享 engine 状态（但这通常应连同工作队列一起做——queue 是 state 里最热的部分，单独把 store 换 Redis 而 queue 仍进程内，价值有限。**注：工作队列已实现**，见 [ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md)，其 [rc-bridge/redis/conn.mjs](../../rc-bridge/redis/conn.mjs) + [vendor/bun-redis-compat](../../rc-bridge/vendor/bun-redis-compat/) 基础设施本项可直接复用）。

若 rc-bridge 保持单实例且 state 不大，**优先级最低、可长期不做**。

## Redis 方案

### 数据结构映射

| 现状 | Redis | 说明 |
|---|---|---|
| `state.environments{}` | `HASH env`，field=id → JSON | `HSET`/`HDEL` 单字段 O(1)，取代整树重写 |
| `state.sessions{}` | `HASH session`，field=id → JSON | 同上 |
| `state.queue` | 已实现，见 [ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md) | queue 有独立候选、已落地为 `rc-bridge/engine/work-queue/`，本项不重复覆盖 |
| `save()` 整树落盘 | 去掉 | Redis 本身持久（AOF/RDB），单命令即落 |

## 收益

- 单字段写 O(1)，消除整树 stringify 写放大；
- 跨进程共享 engine catalog（配合 work-queue 才有意义）；
- 去掉自制的 temp+rename + corrupt-recovery（Redis 持久层接管）。

## 代价与风险

- **收益天花板不高**：若不同时做 work-queue，最热的写（队列变更）仍在进程内，单独换 store 优化的只是 env/session 的低频写；
- `state` 是被 engine **就地 mutate 的普通对象**（[index.mjs](../../rc-bridge/engine/index.mjs) 直接 `state.environments[id] = env`）——换 Redis 后「同步就地改内存 + save」范式变成「异步读改写」，engine 全部方法要异步化，波及面不小；
- 现有 store 测试 [store.test.mjs](../../rc-bridge/engine/store.test.mjs) 要改。

## 工作量估计（粗）

低-中，但**性价比取决于是否连 work-queue 一起做**。单独做：engine 方法异步化的连锁成本 vs. 仅优化低频写的收益，通常不划算。**建议并入 work-queue 改造一起评估，不单独立项实施。**

## 决策待定项（用户拍板）

1. 是否与工作队列的 Redis 化**合并为一次 rc-bridge → Redis 迁移**？——工作队列**已实现**（[ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md)），故本项现在是「**在已就绪的 redis 基础设施上增量做**」：直接复用 [rc-bridge/redis/conn.mjs](../../rc-bridge/redis/conn.mjs)（懒单例 + presence gate）与 vendored shim，无需再引客户端，只新增 env/session 的 HASH 适配。
2. 若单独做，能接受「为低频 env/session 写异步化整个 engine」的成本吗？

## 参考

- intercom 的 `kvbase`（单 JSON 记录 RMW 原语）、self/session HASH 布局（[docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md) §5.1/§5.3）——「Redis HASH 存 per-id JSON 记录」的现成范式。
