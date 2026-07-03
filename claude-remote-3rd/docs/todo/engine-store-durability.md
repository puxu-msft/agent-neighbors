# TODO — rc-bridge engine store 持久化：SQLite 耐久平价（原「换 Redis HASH」候选，已重定向）

> **状态：待评估（低优先、可长期不做） · 类别：持久化 · 优先级：⭐**
> **结论先行**：原候选「把 engine store 换 **Redis** HASH」**方向被否**——经对抗复审，Redis 的跨进程性对本项无用（见 §决定性事实），且**与项目自身的 ADR-023/024「单机北极星、为耐久态否掉 Redis」自相矛盾**。若要做，正解是 **SQLite（bun:sqlite 原生 JSON/JSONB，照 MA 的 ADR-023 范式）**。但**动机也被重定**：不是性能（写放大在真实规模下可忽略），而是**耐久平价 + 让 session/notification 扛得住重启**——这是个可选 feature，非性能修复。
> 涉及文件：[rc-bridge/engine/store.mjs](../../rc-bridge/engine/store.mjs) · [rc-bridge/engine/index.mjs](../../rc-bridge/engine/index.mjs) · **[rc-bridge/api/control-plane.mjs](../../rc-bridge/api/control-plane.mjs)（真正的改造面，见 §真实成本）** · 范式参考 [managed-agents-api/core/store.ts](../../managed-agents-api/core/store.ts)（ADR-023）

## 现状（核实过）

- [store.mjs:20](../../rc-bridge/engine/store.mjs) 的 `save()` 每次都把**整棵** `{environments, sessions, queue}` `JSON.stringify` + temp-write + `renameSync` 落盘。
- 但 `save()` **只在三处触发**（[index.mjs](../../rc-bridge/engine/index.mjs)）：`registerEnvironment`、`deleteEnvironment`、内存队列镜像路径。**不是「每次 mutation」**。
- **只有 environment 真持久化**，且基数 **1–32**（一个 orchestrator 进程注册一个「orchestrator」env，[orchestrator.mjs:54](../../rc-bridge/broker/orchestrator.mjs)）→ 整树重写在真实规模下**开销可忽略、非瓶颈**。
- 队列部分：Redis work-queue 开启时 `save()` 已**跳过队列**（ADR-024），队列真值在 Redis、`_state.queue` 只是观测镜像 → env/session 与队列**早已在存储上分离**。

## 决定性事实：env/session catalog 天然单实例（→ SQLite 对、Redis 无用）

原候选担心「多进程会互相覆盖 env/session」——**这在本架构里是假问题**：

- `createEngine` **只在 api 进程内构造一次**（[api/server.mjs:24](../../rc-bridge/api/server.mjs)）；无第二个 engine 实例。
- broker/orchestrator 是**另一个进程**，**只经 HTTP** 访问控制面（[orchestrator.mjs](../../rc-bridge/broker/orchestrator.mjs) 的 `RC_CONTROL_BASE`/`jpost`/`POST /v1/environments`/`GET /work/poll`）——**从不 import `createEngine`**、从不直接碰 `_state`。
- 故 env/session 有**唯一读写者 = 那一个 api 进程**。ADR-024 的「多进程共享」**只针对队列**（队列才是共享资源，其原子 claim 是 Redis 的强项）；env/session 因所有访问都汇入这一个进程而**天然进程本地**。
- **结论**：catalog 单实例 by construction → **SQLite（单实例耐久）正确**，Redis 的跨进程性对 env/session **买不到任何东西**。（唯一需重议的情形：有人真跑多个 api 进程放 LB 后——非当前设计。）

## 为何 SQLite 而非 Redis（真实动机 = 决策一致性 + 耐久，非性能）

- **零新依赖**：`bun:sqlite` 内嵌，rc-bridge 纯 bun → 加 SQLite **零依赖**；Redis 要跑 daemon。
- **ADR 一致性（最强论据）**：ADR-023 为 MA、ADR-024 为工作队列，都**在单机北极星下明确否掉 Redis 作耐久单机态**。原「engine store 换 Redis」提案**违背项目自身决策**；SQLite pivot 把它**拉回一致**（与 MA 的 `(id, json)` 行 + 单行 upsert + WAL 同构）。
- **durability 平价**：bun:sqlite WAL + `synchronous=NORMAL` 达 ADR-023 门槛，与现 `writeFileSync`/`renameSync`（无显式 fsync）同 OS-崩溃窗口——非回归。
- **SQLite 原生 JSON 够用**（探测 bun 内置 SQLite **3.53.0**）：JSON1（`json_extract`/`json_each`）、`->`/`->>` 操作符、**JSONB 二进制**、`json_set` 原地部分更新、**JSON 路径可建索引**。env/session 存成 JSONB 列即可，查字段/部分更新/索引都原生。

## 真实成本：不是「like-for-like 换后端」，也不是「异步涟漪」

原候选把成本写成「engine 方法异步化」——**错**：bun:sqlite **同步**，env 的 `register/get/delete` 可保持同步。真正的活是另一处，且更大：

- **session / notification 现在从不持久化、且直接改 `engine._state`**：control-plane.mjs 里 `engine._state.sessions[id] ??= {...}`（[:15](../../rc-bridge/api/control-plane.mjs)）、`sess(id).status = 'created'`（:81/:91/:119）、`engine._state.notifications ??=`（:17）、`notif.lastDecision = …`（:120）——**没有一处调 `save()`**（`save()` 只为 environment 触发）。故 **session/notification 是纯内存态、重启即丢**。
- 换 SQLite 让它们持久 = **新行为/feature**（不是等价替换）。真活 = 把这些**直接 `_state` 改写全部路由过 store 方法**（`putSession`/`putNotification`），并**抄 MA 的 write-through 缓存**（[store.ts:19,114-119](../../managed-agents-api/core/store.ts)）保住「`getEnvironment` 返回活引用、就地改可见」的现契约（[index.mjs:58](../../rc-bridge/engine/index.mjs) 返回活引用，同 MA `getEnv`）。
- ⚠️ **可能冗余**：ADR-023 里 bridge session 的恢复本就**交给 lease-reclaim 队列**（worker 崩溃/重启由 rc-bridge 队列回收）——所以「持久化 MA-侧 session 记录」对 bridge 会话可能**用处有限**；值不值得先想清楚。

## 可复用（若决定做）

直接搬 MA 的 [core/store.ts](../../managed-agents-api/core/store.ts) 范式（ADR-023）：`(id, json)` 行 + `INSERT … ON CONFLICT DO UPDATE` 单行 upsert + WAL + **write-through Map 缓存**（保活引用契约）+ **损坏文件 `.corrupt` 旁置重开**（[store.ts:41-51](../../managed-agents-api/core/store.ts)）。env 用同步方法；queue **不碰**（已归 work-queue 端口）。可选 JSONB 列 + `->>` 索引（若要按 env type 查）。

## 决策待定项（未来会话/用户拍板）

1. **env/session catalog 会不会真多进程？** 证据说**不会**（一个 in-process engine、broker 只经 HTTP）。若维持 → **SQLite 对、Redis 免谈**。仅当有人真跑多 api 进程 LB 时才重议。
2. **目标是性能还是耐久平价？** 写放大是**非问题**（env 基数小、频率低）→ 冲性能**不做**。唯一诚实理由 = **让 session/notification 扛住重启 + 与 MA 耐久平价 + 回归 ADR 一致**。
3. **值不值得 / 优先级**：store.mjs 自陈 "not built for scale"；按本候选自身的触发条件（单实例 + 小 state）**本就不该 fire**。除非明确想要 catalog 耐久平价，否则**可长期不做**。且注意 §真实成本的冗余风险（bridge session 已由 lease-reclaim 管）。

## 若实施：验证方向

- 照 ADR-023 的验证：`registerEnvironment` → 重启（新建 `createEngine` 同 dataDir）→ `getEnvironment` 仍在；session 驱动 → 重启 → session 记录仍在（新持久化行为）；损坏 DB → `.corrupt` 旁置不崩。
- 回归门：rc-bridge `bun test && bun scenarios/spawn-contract.mjs && bun test-selfcheck.mjs`（后两个需 `dangerouslyDisableSandbox` + 后台任务，见工作队列经验）；确认 write-through 缓存保住 `getEnvironment` 活引用契约（现有 index/store 测试）。
- **零依赖确认**：`bun:sqlite` 内嵌，无 package.json 改动。

## 参考

- [ADR-023](../decisions/2026-06-30-ma-sqlite-persistence.md)（MA SQLite 范式：write-through 缓存 + 单行 upsert + WAL + corrupt-quarantine；及「为何 SQLite 胜 Redis」的单机北极星论证）。
- [ADR-024](../decisions/2026-07-03-rc-bridge-redis-work-queue.md)（work-queue 的 Redis 只为**队列**共享；env/session 仍 file——本项接手把 file 换 SQLite）。
- 本候选原文（Redis HASH 版）已被本次重写取代；对抗复审结论：SQLite 方向 **CONDITIONALLY-SOUND**（条件 = 维持单实例），Redis 原版**动机被推翻**。
