# TODO — 会话生命周期共享状态换 Redis（分布式租约）

> **状态（2026-07-03 更新）**：**多副本归属/路由部分——当前单实例（一个 redis + 一个 sqlite）不做**（单进程下 idle/reconcile/live 本就正确，无跨副本误杀/路由需求）。其中「实时状态→Redis」的一半已落地为**实时会话注册表** `ma:sess` + `ma:node`（见 [ADR-025 追补](../decisions/2026-07-03-managed-agents-api-redis-sse.md) + [events/contract.md](../../managed-agents-api/events/contract.md)）。剩余的**多副本归属/路由/owner-death 接管**仅在真要多副本时做，下文为当初评估、保留溯源。
> 类别：并发 · 优先级：⭐⭐
> 涉及文件：[managed-agents-api/routes/server.ts](../../managed-agents-api/routes/server.ts)（`live` / `idleTimers`）· [managed-agents-api/core/reconcile.ts](../../managed-agents-api/core/reconcile.ts)

## 现状

managed-agents-api 的会话运行态假设「**本进程拥有全部会话**」：

- `live = new Map<string, Live>()`（[server.ts:55](../../managed-agents-api/routes/server.ts#L55)）：session id → 活运行句柄（cloud 的 `Session` 对象 / bridge 的 driver），进程内；
- `idleTimers = new Map<string, Timeout>()`（[server.ts:72](../../managed-agents-api/routes/server.ts#L72)）：idle 超时判定，进程内 `setTimeout`；
- boot reconcile（[reconcile.ts](../../managed-agents-api/core/reconcile.ts)）：重启后把「非终态但已无 live 句柄」的 cloud 会话诚实置为 terminated（其 claude 子进程随上个进程死了、驱动不了）。bridge 会话留给 lease-reclaim 队列回收（ADR-013/019）。

## 问题

这些全是**进程本地**假设，多副本下会互相打架：

- **会话归属**：session S 的 live 句柄在进程 A，进程 B 收到 `POST .../events` 却没有 S 的句柄 → 404；
- **idle 判定**：idle 超时归哪个进程判？多进程各自 `setTimeout` 会重复/冲突；
- **boot reconcile 会误杀**：进程 B 重启时看到进程 A 正在跑的 cloud 会话「本进程无 live 句柄」→ 按现逻辑会把**别的活进程的会话**置为 terminated。这是多副本下的正确性 bug（现单进程无此问题）。

## 何时才值得做（触发条件）

- managed-agents-api **多副本**部署时**必须**做，否则会话归属 + reconcile 误杀直接破坏正确性；
- 这是 **SSE 事件扇出（已实现，见 [ADR-025](../decisions/2026-07-03-managed-agents-api-redis-sse.md)）的配套项**——事件扇出解决「消息送达 + 跨副本订阅 + 重连回放」，本项解决「会话归属与生命周期」（POST 驱动、terminate、idle、catalog GET 的 owner 归属），是多副本闭环剩下的一半。ADR-025 已埋下最小存活标记（`ma:live` + owner beat），本项把它扩成完整归属/reclaim/转移。

单副本下**完全不必做**（现逻辑正确且简单）。

## Redis 方案

### 数据结构映射

| 现状 | Redis | 说明 |
|---|---|---|
| `live` Map（谁持有会话运行态） | `HASH` session→ownerNodeId + 节点心跳 `SET owner:<node> EX ttl` | 路由：`POST .../events` 先查 owner，非本节点则拒/转发 |
| `idleTimers` Map | `ZSET`，member=sid、score=last_activity_ts | 由**单一** reaper（或抢锁的节点）定时 `ZRANGEBYSCORE 0 now-idleMs` 扫，取代每进程各自 setTimeout |
| boot reconcile 判「无 live 句柄」 | 判「owner 节点心跳已过期」 | 只回收 **owner 心跳过期** 的会话，绝不误杀别的活节点的会话 |

**关键点**：cloud 会话的 live 句柄（`Session` 对象、claude 子进程）**本质是进程本地资源、无法搬进 Redis**——Redis 只能存「哪个节点持有它」的路由信息 + 存活心跳。因此多副本模型是「会话钉在其 owner 节点，请求按 owner 路由；owner 死了才由存活的节点接管/回收」，不是「会话状态无处不在」。

## 收益

- 多副本下会话归属正确、reconcile 不误杀；
- idle 判定收敛为单一 reaper，不再多进程重复；
- worker/节点崩溃后会话回收跨节点可见。

## 代价与风险

- 这是把单机 lifecycle **改造成分布式租约**，复杂度最高的一项（涉及节点心跳、owner 路由/转发、reaper 选主）；
- cloud 会话无法真正「迁移」，只能「owner 死则置终态」——语义上比单机弱（会话不可跨节点续跑）；
- reconcile 逻辑从「无 live 句柄即回收」改成「owner 心跳过期才回收」，边界要仔细（启动宽限、脑裂窗口）；
- 引入选主/租约后，测试要覆盖分区场景。

## 工作量估计（粗）

高。是四项里最复杂的，本质是引入一层分布式协调。**建议最后做，且只在确定要多副本时做**。

## 决策待定项（用户拍板）

1. 是否确实要 managed-agents-api 多副本？（否则坚决不做）
2. 会话 owner 死后策略：**直接置终态**（简单、会话丢失）还是**尝试接管**（cloud 会话的 claude 子进程无法接管，故通常只能置终态）？
3. idle reaper 选主用什么（Redis 锁 `SET NX EX` / 固定 leader / 每节点扫自己 owned 的）？

## 参考

- intercom 的二态存活模型（beat 新鲜度 + PID 快路径，[docs/ARCHITECTURE.md](../../../plugins/intercom/docs/ARCHITECTURE.md) §6/§10.1）、锁租约回收（§11）——「用心跳新鲜度判存活 + 过期回收资源」的成熟范式，直接对应本项的 owner 心跳 + 会话回收。
