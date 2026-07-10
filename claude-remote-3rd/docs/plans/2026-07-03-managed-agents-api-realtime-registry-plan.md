# Plan — managed-agents-api 实时会话注册表（single-instance, 纯附加, 零触碰已发布 relay）

## Context（为什么 + 用户拍板 + 复审修正）

用户把前提简化为「**总是一个 redis + 一个 sqlite**」（单实例）→ 多副本归属/路由整体作废（单进程下 idle/reconcile/live 本就正确）。用户选定本单元 = **实时会话注册表**：落地 Q1 原则「实时状态（心跳/在线存活/忙碌空闲）→ Redis，耐久→SQLite」，让**外部工具不经 MA HTTP 即可读会话实时态**。

**对抗复审的关键修正（NEEDS-REVISION → 采纳其 trim）**：原计划想把 ADR-025 的 `ma:live`（bool 存活标记）*重命名*成富记录 `ma:sess` 并让 SSE relay 门改读它——这被否，因为：① 单实例下 SSE relay 门（`server.ts:389` 仅当 `live.get(sid)` **未命中**才触发）+ pump 的 `checkRelayMarker` **是死代码**（单进程拥有自己全部会话、永不 miss、永无 relay 条目），改它**零 MA-内部收益**；② 改它会给**已发布的多副本 relay 路径引入丢事件/提前关流竞态**（`status=terminated` 是独立于 stream terminal 的第二个异步信号，可能抢先触发 synthetic-terminal + 丢游标 + 关流），而多副本恰是本次 out-of-scope。

**故本单元纯附加**：`ma:sess` + `ma:node` 是**新键**（仅供外部观测）；`ma:live` + relay 门 + `checkRelayMarker` + `isMarkedLive` + `startLiveMarkerBeat` 的 ma:live 行为**一字不改**。零回归、100% 交付单实例价值、留干净的多副本升级路径（未来加 owner 字段 + 换门，在真正跑 relay 的多副本单元里连同 M1 的 happens-before 一并解决）。

**诚实定位**：`ma:sess` 单实例下**无 MA-内部消费者**（relay 死代码），其消费者是**外部观测工具**（用户明确诉求）。这是一次「向 Redis 发布实时会话态」的 observability publish，不是改 MA 行为。

## Redis 表示（新增，opt-in `MA_REDIS_URL`）

- **`ma:sess:<sid>`** = JSON `{ status, kind, agent_id, environment_id, created_at, updated_at }`。`SET ma:sess:<sid> <json> EX LIVE_TTL`。
  - **写点**（与 `SessionObj.status` 六写点同址，best-effort、`redisOn()` 门内）：创建（status `idle`）· makeSink 状态推进（running/idle，server.ts:330/333）· terminal（status `terminated`，server.ts:334）· terminateLive terminal（135）· reconcile 孤儿（terminated）。**全记录覆盖式 SET**（每写点都有完整字段，无需 RMW）。
  - **kind 来源**：`SessionObj` **无** top-level kind——从 env type 取（makeSink 闭包有 `envType`；terminateLive/reconcile 经 `store.getEnv(s.environment_id).config.type`）。
  - **terminal 写带 fresh `EX LIVE_TTL`**（不是裸 SET、不是 KEEPTTL）→ terminated 记录有确定 grace 窗供观测者读，随后自然过期（`live.delete` 后 beat 不再刷 → ≤45s 清）。
- **`ma:node:<replicaId>`** = JSON `{ started_at, beat_at }`，`SET EX LIVE_TTL`，beat 每拍刷新（与会话无关）→ 0 会话也能观测「MA 在线」。`replicaId` = `ids('replica')`（给 `core/ids.ts` 的 `IdPrefix` 加 `'replica'`，**经 salt 铸得测试稳定 id、可 flush**）。shutdown DEL 它。
- **beat 附加刷新**：extend 现有 `startLiveMarkerBeat`（它已每 15s 对 owned sid 刷 ma:live）**追加**：对同一 owned sid `EXPIRE ma:sess:<sid> LIVE_TTL`（仅顶 TTL、不重写记录 → 无 per-tick 记录组装，解 S2）+ `SET ma:node:<replicaId> EX`。ma:live 的原行为不动。

## 代码改动（附加为主，不删 ma:live）

- **`events/config.ts`**：**加** `sessKey(sid)=ma:sess:<sid>` + `nodeKey(id)=ma:node:<id>`。`liveKey` **保留**。
- **`events/fanout.ts`**：**新增** `writeSessRecord(sid, record)`（SET EX）、`readSessRecord(sid)`（GET+parse，供测试/外部）、`refreshSessTtl(sid)`（EXPIRE）、`writeNodeBeat(replicaId)` / `delNode(replicaId)`。`startLiveMarkerBeat` **改签名**加 `replicaId` + `sessSids()`：原 ma:live 刷不动，追加 `EXPIRE ma:sess` + node beat。`markLive/unmarkLive/isMarkedLive/checkRelayMarker` **不动**。
- **`routes/server.ts`**：
  - 铸 `replicaId`（buildServer 顶部）。
  - 创建（bridge:352 / cloud:360，**保留** `markLive`）：**追加** `writeSessRecord(id, {status:'idle', kind, ...})`。
  - makeSink 状态推进（330/333）：追加 `writeSessRecord`；terminal（334，**保留** `unmarkLive`）：追加 `writeSessRecord(terminated)`。
  - terminateLive（131 保留 unmarkLive / 135）：追加 `writeSessRecord(terminated)`。
  - beat（89）：传 `replicaId` + owned sid 集。
  - reconcile 孤儿（94，**保留** unmarkLive）：追加 terminated 记录（可选，单实例无观测者、但一致）。
  - shutdown（516）：`delNode(replicaId)`。
  - **relay 门（389）、pump checkRelayMarker：不动**（仍读 ma:live）。

## Phases（每阶段绿、无-redis 零回归、不碰 relay）

1. **注册表 API + config 键**：fanout 的 write/read/refresh/node + `IdPrefix` 加 replica。**门：fanout 单测（skip-if-unavailable）证 writeSessRecord/read/refreshTtl/node beat**。
2. **接入 server.ts（纯追加）**：replicaId + 各写点追加 `writeSessRecord` + beat 传参 + shutdown delNode。ma:live/relay 全不动。**门：MA 全测（redis up+down）绿——已发布 sse-redis/sse-cross-replica 测试断言不变仍过（证 relay 零回归）**。
3. **观测性测试**：redis 测试证「创建→ma:sess idle；驱动→running→idle；archive→terminated（带 grace TTL）；beat EXPIRE 顶 TTL；不 beat→过期；ma:node 在线/shutdown 清」。给已发布 sse 测试的 afterAll **追加** `ma:sess:`/`ma:node:` 前缀清理（不改断言，仅补清理防泄漏）。
4. **收尾**：ADR-025 追加「§ 实时会话注册表（附加、单实例、不改 relay）」+ `events/contract.md` 加 ma:sess/ma:node schema + 明示「ma:live 仍是 relay 的存活门、ma:sess 是独立观测记录、单实例无 MA-内部消费者」+ todo `redis-session-lifecycle.md` 标注（多副本路由单实例不做；实时注册表已落地）+ 全仓收尾复审。

## 测试

- **无-redis 缺省**：所有 `writeSessRecord`/beat 在 `redisOn()` 门内 → no-op；MA 全测不变。
- **redis（skip-if-unavailable，`redisEnabled:true` opt、独立 salt、`flushPrefix('ma:sess:session_'+SALT)` + `flushPrefix('ma:node:')`（或 salt 铸的 node id）、绝不 flushDb）**：注册表生命周期 + TTL + node 心跳。
- 回归：MA `bun test`（up+down）；已发布 sse 测试**断言零改**（只补清理）；rc-bridge/compose 不受影响。

## 活文档

- ADR-025 追加小节：`ma:live` 保持（relay 门）；**新增** `ma:sess`（富实时记录）+ `ma:node`（进程心跳）供外部观测；单实例定位；纯附加、零 relay 触碰；多副本升级路径（加 owner + 换门，届时解 stream-terminal↔record-terminal 的 happens-before）。
- `events/contract.md`：ma:sess/ma:node schema + 两键分工（ma:live=relay 门、ma:sess=观测镜像非真值）+ 单实例范围 + best-effort 一致性（真值 SQLite、TTL 最终自清）。
- todo `redis-session-lifecycle.md`：状态标注，不删。

## Verification

1. MA `bun test`（无 redis）全绿；缺省行为不变。
2. 本地 redis：注册表测试真跑；`redis-cli GET ma:sess:<sid>` 手看会话实时态、`GET ma:node:<id>` 看进程在线。
3. **已发布 sse-redis / sse-cross-replica 测试断言零改仍绿** → 证 relay/ma:live 零回归（复审 M1/M2 的根因——触碰 relay——被本次「不碰」直接消除）。

## 风险 / 取舍

- **ma:live 与 ma:sess 并存**（每活跃会话两键）：冗余，但换来对已发布 relay 零触碰、零回归（复审明确接受）。未来多副本单元可合一（届时解 M1 的 happens-before）。
- **ma:sess 是 best-effort 观测镜像、非真值**：与 `SessionObj.status` 各写各；崩溃/redis 抖动瞬时不一致；真值恒 SQLite，TTL 保证最终自清。contract 记明。
- **单实例无 MA-内部消费者**：诚实——ma:sess 仅供外部工具；relay 门仍读 ma:live。价值 = observability publish（用户诉求），非改 MA 行为。
- **测试 buildServer 众多 → ma:node 键堆积**：salt 铸 replicaId 使确定可 flush + shutdown DEL + 45s TTL 兜底。
