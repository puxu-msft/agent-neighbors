# Plan 2 — Redis Backend + Cross-Machine (Roadmap)

> ⚠️ **已归档·时点快照(仅供溯源)。** 本路线图为全部存储端口实现 Redis 后端 + 跨机正确性，并以 1A 写就的后端无关契约测试证明每个 Redis 适配器满足同一契约（当时 FS 仍为默认、Redis opt-in）。
> **现状：部分沿用、部分被取代——Redis 后端 + 跨机 + 6 端口抽象已实现且为当前唯一后端，但本计划「FS 默认 / Redis opt-in / 双后端 parity」框架已被取代。** 阶段1 收口后 **Redis 成为唯一后端、FS 整体删除**；`redis` 从 optionalDependency 升为一等依赖；`REDIS_URL` 并入单旋钮 `STORAGE_BACKEND`；esbuild bundle 已删（改运行时依赖范式 C′）；`common/lib/`→`plugins/intercom/lib/`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代：FS 适配器与双后端 parity 契约、`build/build.mjs external:['redis']` bundle、独立 `REDIS_URL`、`NEIGHBORS_*` env 名、`docs/superpowers/`→`docs/archive/`。

> Executed in worktree `feat/storage-2-redis` (branched from main `16070d7`). Each milestone = its own bite-sized plan, subagent-driven + adversarial review, ending green. Merge to main at P7.

**Goal:** Implement the Redis backend for all 5 storage ports + cross-machine, **proving each adapter satisfies the SAME contract tests** the FS adapters pass (written backend-agnostic in 1A), plus a dual-namespace cross-machine integration test. ~~FS stays the default; Redis is opt-in.~~ (现：FS 后端已整体删除，Redis 是唯一后端、且为默认)

> ⚠️ **本节为当时的设计快照——配置/依赖在本轮收尾后被邻居重构取代**（下方 STATUS 与 follow-up 仍准）：
> ① `redis` 已从 optionalDependency **升为一等 dependency**（默认装）；② **不再有独立 `REDIS_URL`**——合并进**单旋钮 `STORAGE_BACKEND`**（吃 scheme：`fs` / `redis` / `redis://host:port` / `rediss://…`），且 **redis 现为默认后端**、已声明为 userConfig 旋钮；③ 启动期 fail-fast（redis 不可达即 MCP 非零终止 / 钩子快退）。权威现状见 [docs/ARCHITECTURE.md](../../ARCHITECTURE.md) §5/§13。


**Environment:** real Redis at `localhost:6379` (redis 8.8.0, via brew). `redis-cli` at `/home/linuxbrew/.linuxbrew/bin/redis-cli`. `notify-keyspace-events` currently empty (enable for WatchPort in P5).

**Client:** `node-redis` (`redis` pkg) as **optionalDependency** + dynamic `import('redis')`. Build marks `redis` **external** (`build/build.mjs` BUILD_OPTIONS `external:['redis']`) so bundles stay FS-zero-dep / install-by-copy safe. Redis backend in bare hooks requires `node_modules` present (acceptable per spec D3 — Redis is opt-in, breaks install-by-copy only when used).

**Selection (already in factory):** `CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND=redis` (or per-port `..._BACKEND_<PORT>=redis`) + `..._REDIS_URL` (default `redis://127.0.0.1:6379`) + `..._NEIGHBORS_NAMESPACE` (cross-machine repoKey, P6).

## Contract-test replay (the core method)
The 1A contract functions (`tests/contract/{kv,message,lock,liveness,watch}-contract.mjs`) are backend-agnostic. Each port gets a Redis wirer `tests/contract/redis-<port>.test.mjs` that:
- connects to `REDIS_URL`, **SKIPS the whole suite if Redis unreachable** (so `npm test` stays green without Redis),
- `FLUSHDB` (or a unique namespace) per test for isolation,
- runs the SAME `xContract(test, 'redis', () => getRedisXStore())`.
Both green (fs + redis) ⇒ the abstraction is proven backend-agnostic.

## Hard design rules (from spec §4–§8 + Plan-2 carried entry criteria)
- **§5.4 seq ordering:** MessageStore `publish` Lua = `seq=INCR k; ZADD chan seq member; HSET payload` (atomic, single RTT). `_order`=seq; `list`=`ZRANGEBYSCORE`. ULID stays identity only.
- **§5.2 lock steal:** Lua compare-and-delete by `lease` (`if HGET/GET lease==expected then DEL`). `tryCreate`=`SET NX`.
- **M3 Redis BLOCKER:** the cross-id overlapping-lock no-double-grant proof relied on FS sync-bodied ops; Redis async breaks it. **Serialize overlapping `lockAcquire` by canonical-prefix** (an in-process async mutex keyed by canonical resource, not lockId) **or** a server-side overlap-aware atomic. Add a concurrent-overlap regression test.
- **§6a server-TIME liveness:** beat + freshness computed from `redis.call('TIME')` (single authority), NOT cross-machine wall clock. `LivenessStore` Lua. (PEXPIRE-existence can't give graded ageMs → use server TIME.)
- **§4.4 WatchPort:** keyspace notifications (`CONFIG SET notify-keyspace-events`) OR `XREAD BLOCK`; MUST SUBSCRIBE-then-recheck-predicate (close the check→subscribe window) AND keep a poll `tickMs` fallback (edge loss / disconnect). Degrade to poll + `diag` if notifications unavailable.
- **§7a alias atomic claim:** `LockStore.tryCreate(aliasKey, {sid})` cross-machine atomic; gcDeadSessions reaps the alias-claim key. (Deferred from 1B.)
- **§7 cross-machine repoKey:** Redis key prefix `neighbors:{<repoKey>}:` where repoKey is cross-machine-stable (root-commit hash / remote URL / explicit `NEIGHBORS_NAMESPACE`), NOT local path.
- **§5.5 weak-commit:** Redis must NOT use MULTI to make cross-port commit more atomic than FS (keep the idempotent-recollect contract). publish-Lua is intra-port (fine).
- **list never throws / skips bad members** (per-member parse). `list` returns `_order`/ts for ordering+gc.
- **Hook Redis lifecycle:** one-shot hooks `finally client.quit()`, connect deadline ≤500ms, degrade-to-skip on failure (don't block session). PostToolUse beat fire-and-forget option.

## Milestones
- **P1 — Foundation + KVStore:** add `redis` optionalDep + install; `storage/redis/conn.mjs` (lazy client, REDIS_URL, namespace prefix); factory dynamic-imports redis adapters; `build` external:['redis']; `storage/redis/kv.mjs` (get/put/HSET-patch/Lua-casNumber/HINCRBY-incr/del/SCAN-or-set list); Redis test harness (connect/flush/skip); replay kv-contract on redis. Proves the whole pipeline end-to-end.
- **P2 — MessageStore:** `storage/redis/message.mjs` — publish-Lua seq, ZRANGEBYSCORE list, maxId, claim-Lua (ZREM new + ZADD cur + HSET claimed_ts). Replay message-contract (incl concurrent-claim single-winner, ordering).
- **P3 — LockStore:** `storage/redis/lock.mjs` — SET NX, read, SCAN list, lease compare-and-delete Lua (remove/steal). Canonical-prefix acquire serialization (the M3 blocker). Replay lock-contract + add cross-id concurrent-overlap test.
- **P4 — LivenessStore:** `storage/redis/liveness.mjs` — beat/freshness via server TIME Lua, listFresh. Replay liveness-contract.
- **P5 — WatchPort:** `storage/redis/watch.mjs` — keyspace notif + poll fallback + SUBSCRIBE-recheck + onTick/predicate/why. Enable notify-keyspace-events. Replay watch-contract.
- **P6 — Cross-machine:** repoKey (NEIGHBORS_NAMESPACE/root-commit); alias atomic claim (§7a) + gcDeadSessions reap; dual-namespace cross-machine integration test (two clients, injected clock skew, verify ordering/locks/liveness/wake/gc/alias cross-"machine"); hook connection lifecycle.
- **P7 — Merge:** full FS+Redis green; `npm test` (Redis tests skip if no redis, run when present); merge to main (rebuild bundles canonically); notify.

## Per-milestone plan files: `docs/archive/plans/2026-06-16-storage-2-p{N}-<slug>.md`

---

## STATUS: COMPLETE（2026-06-16，已合入 main @ 8846bfe，413/413 全绿）

P1–P5（5 端口 Redis 适配器 + 契约复跑）、P6（跨机）、P7（合并）全部完成：
- **P6.0** main 并入分支（仅 docs/memory，零代码重叠）。
- **P6.1** 锁原子 `acquireExclusive`（防跨进程双授）。**设计经对抗审查否决了全局 gate 与朴素全-Lua-重算**：
  reclaimable/overlap 判定留 JS（端口无关、保 per-port 后端混用），仅「偷可回收 + 残留重叠即中止 + SET NX 建己」
  由单段原子 Lua 提交。Redis 上 verify-min 是首要跨 canonical 去重（in-process mutex 跨进程零作用）。
  含 Lua guard 镜像 isLockRec（holder_alias）+ 同 canonical DEAD 回收修复（均后台对抗审查/自审捕获）。
- **P6.2a** 投递路径 `_order` 迁移（deliver 6 处 + on-session-start 基线端口化）。FS 下 `_order===id` 行为零变化。
- **P6.3** 别名原子认领 §7a（自愈式：LockStore.tryCreate + aliveState 死者回收 + 启动宽限护窗）。
- **P6.4** 跨机 repoKey（git 根提交哈希派生 namespace，跨克隆/跨机稳定）。
- **P6.5** 双 actor 跨机集成测试（seq 抗时钟偏移 / 锁原子 / 服务端 TIME 存活 / 别名唯一 / wake）。
- **P7** FF 合并 main，bundle 规范（worktree==main 构建），`npm install` 装 redis optionalDep，413/413 0 skip。

### 延后的 follow-up（非 Redis 硬阻塞，已记录）
1. **P6.2b**：`chancursor.mjs` + `channel-server.mjs` 的 channel 推送游标仍按 `m.id` 比较 → 跨机应迁 `_order`。
   非硬阻塞（m.id 总是串、单机可用；跨机仅推送去重轻微毛刺）。与 crimson-fox 的 channel-dedup 纠缠，
   宜由 dedup owner 收口时一并迁移（已点对点知会 crimson-fox）。
2. **gc-on-Redis**：`gc.mjs` 完全 FS 耦合（readdirSync/unlinkSync）→ Redis 后端下 gc 是 no-op，死会话元数据/
   已读广播在 Redis 永不回收（**存储泄漏，非正确性问题**）。需后续把 gc 三件套（gcBroadcast/gcInboxCur/
   gcDeadSessions）改为经端口（LivenessStore/KVStore/MessageStore）跨后端工作。别名认领靠自愈回收，不依赖 gc。

---

## 生产收尾（Production Wrap，A/B/C/D）—— Redis 后端真正生产可用

P1–P7 证明了**适配器层**后端无关，但一轮 gc 重设计的对抗审计意外挖出一个**已合入 main 的 Plan 2 生产级缺陷**，
故追加这一轮把 Redis 后端做到端到端生产可用。每步经独立 subagent 全面审计 + 对抗复审、达成共识后实施。

**头号缺陷（已修）**：`writeSelf` 旧版 FS 直写 `.self`、从不经端口 → Redis 后端下生产环境 self 记录只落 FS、
不落 Redis，而 Redis liveness 读 `kv:self:*` → `listFresh`/`onlineAliases`/`aliveState` 生产**全空**、liveness
根本不工作（契约/集成测试靠 raw client 种 `kv:self` 才绿，掩盖了此洞）。即:适配器对，但**消费者播种路径未端口化**。

- **D** — Redis `MessageStore.delete` 改单 Lua（ZREM+HDEL 原子；对抗审查 #6：两次 await 半删致 HASH 悬挂泄漏）。
- **A** — self 记录端口化（`writeSelf`/`readSelf`/`aliasForSession` async，经 KVStore ns `self`，patch 合并保 resume
  beat_ts，**不再设 beat_ts**→由 beat 建后端正确格式）。async 涟漪:6 钩子 + helpers + ~20 测试。**修复后 Redis
  liveness 生产端到端可用**（+3 生产路径证明）。对抗审查判定生产可靠（并修了 channel-server Promise-as-alias 潜伏 bug）。
- **B** — status 端口化（`setStatus`/`getStatus` async，经 KVStore ns `status`；Redis 跨机状态同步；listWithStatus
  Promise.all + 畸形别名自守；find-session 预解析）。+2 Redis 证明。
- **C** — gc 后端无关化（纯域 over 端口）+ `MessageStore.deleteInbox`。gcDeadSessions **驱动自 listFresh 的
  server-clock ageMs**（结构性消除对抗审查两个 CRITICAL：`Date.parse(数值 beat_ts)`=NaN 永不回收 / 跨机时钟偏移
  误杀活会话）；删序 self 作哨兵；加 chan 回收；异型 _order 守卫；去 mtime 兜底。gc.test 重写 + redis-gc 4（**含
  跨机活会话不误杀**）。对抗审查判定生产可靠。

**全量 442/442**（A/B/C/D + crimson-fox P6.2b/Tier2 + golden-puma 惊群修复 + cobalt-raven 记忆，已 reconcile）。

### 更新后的 follow-up
- ✅ **P6.2b**（chancursor/channel-server `_order`）：crimson-fox 收口（d3b9e1a）。
- ✅ **gc-on-Redis**：本轮 C 完成（gc 纯域 over 端口，redis-gc 证明真回收）。
- ✅ **C-1（孤儿泄漏）**：**已根治**（143577e）。① `LivenessStore.register` 单原子操作建记录+设后端正确 beat_ts
  → seed-then-crash 孤儿无从产生（坍缩 writeSelf→beat 两步、去 patch-merge、简化 on-session-start/registerActive）；
  ② listFresh 发射 seed `ts` + 纳入无-beat 记录，gcDeadSessions 对无-beat 用 ts 兜底年龄 → 回收者完备（含 legacy）。
  经独立对抗审查判生产可靠（8 向量全化解）。
- ✅ **build.mjs bundle 漂移**（crimson-fox 揪出）：**已根治**（9475f0f write:false 与 freshness 同源 + 3c7892e
  `absWorkingDir: ROOT` 使路径注释 cwd 无关）→ 任何 cwd/checkout 构建 bundle 字节确定性，不再每次 FF 产漂移。
- ✅ **find-session 时间炸弹**（预存）：**已根治**（26f3d07）——`now` 依赖注入贯穿 lockList/lockFree/lockHolder/
  gcLocks→reclaimable，find-session 显示与 reclaimable 同时钟、确定性，根除整类（非补丁）。
- ✅ **find-session-on-Redis**：**已完成**（ba643d2）。describeSessions 端口化后端无关——非 global：listSelves
  (`KVStore.list('self')`) + countInbox(`MessageStore`) + liveness 复用运行时 `aliveStateFromRec`/`localPidLiveness`
  （`parseBeat` 兼容 Redis 数值 beat_ts / FS ISO，now 仍注入）；global：`conn.mjs` 导出 `repoKeyFor(cwd)`（per-cwd Map
  缓存）+ `index.mjs` 导出 `backendFor`，Redis 按各会话 cwd 的工作区 namespace 经端口读 self（`readSelfInNamespace`，
  env try/finally 复原，**隔离安全:只本机注册表已知 cwd、绝不盲扫无关工作区**）。刻意语义对齐:无本机有效 PID 的会话
  按 beat 新鲜度纯判（新鲜=ENGAGED/宽窗=AMBIGUOUS/超窗=DEAD），与运行时跨机模型一致。实测真 Redis 可用（非 global
  found 非空 + 数值 beat 三态 + 跨 namespace global + env 复原）；FS 回归仅 1 例语义更新 + 3 例补全；新增
  `tests/contract/redis-find-session.test`（5）。独立对抗审查零 CRITICAL/HIGH/MEDIUM。全量 490/490。
- ✅ **claim new∩cur 对账**：**已完成**（eb8c309）。FS `claim` 是「先建 cur 再删 new」两步非原子（刻意:宁可重复
  不可丢失）；崩在两步间 → 同一 id 同时在 new∩cur（cur=已认领=已投递）。修复（backend-agnostic，Redis 单 Lua 原子
  claim 永不发生、恒 no-op）：`collectUnread` 对在 cur 的 new 残留**立即 claim 自愈**（幂等清 orphan new，不待 commit）
  且不重复投递；`hasUnread` 对称排除残留（防 stranded-only 自旋唤醒 + 防 gcInboxCur 回收 cur 后 new 复活）。提取
  `inboxCurIds` 助手共用。**两轮独立对抗审查**：首轮揪出「仅 collectUnread 去重、commit 受 messages.length 门控 →
  stranded-only 不自愈」HIGH，改为即时自愈 + 对称去重；次轮判 CLEAN。+2 测（co-occurring + stranded-only）。全量 490/490。