# Decision record — `managed-agents-api` SQLite persistence
# 决策记录 —— `managed-agents-api` SQLite 持久化

**Date:** 2026-06-30 (decision) / shipped 2026-07-01 · **Status:** Accepted · **Supersedes:** the jsonl+catalog *mechanism* of [`2026-06-29-production-hardening.md`](2026-06-29-production-hardening.md) ADR-020 (ADR-013's synchronous-durability **bar** is preserved, unchanged). · **Spec:** [`docs/specs/2026-06-30-managed-agents-api-prod-readiness.md`](../specs/2026-06-30-managed-agents-api-prod-readiness.md) (Phase 1: P0-1/2/3, §7). · **Convention:** bilingual, English paragraph first.

This record captures the decisions behind Phase 1 of the prod-readiness spec: making `managed-agents-api` actually survive a restart. The audit found the durable `Store` was never wired into a real entrypoint (in-memory in production), ids were a per-process counter that reset to 0 (collide on restart), and a reloaded live session had no runtime handle (un-driveable, un-closed). The user chose embedded SQLite as the persistence engine, adopted now rather than deferred. Each ADR below traces to shipped, reviewed commits.

本记录沉淀 prod-readiness spec 第一阶段的决策:让 `managed-agents-api` 真的扛得住重启。审计发现durable `Store` 从没接进真入口(生产中纯内存)、id 是每进程归零的计数器(重启碰撞)、重载的活动 session 没有运行时句柄(不可驱动、未闭合)。用户选定嵌入式 SQLite 为持久化引擎、现在即采用而非推后。下列每条 ADR 都对应已交付、已复审的提交。

---

### ADR-023 — MA persistence is embedded SQLite with a write-through cache; ULID ids; reconciled on boot
### ADR-023 —— MA 持久化是嵌入式 SQLite + 写穿缓存;ULID id;boot 对账

**Statement.** The MA resource catalog (agents / environments / sessions) and per-session event log move from the jsonl+catalog files (ADR-020) to embedded **SQLite** (`bun:sqlite`, zero new dependency), stored at `<dataDir>/ma.sqlite` (`:memory:` when no `dataDir`). The engine runs **WAL + `synchronous=NORMAL`** — apples-to-apples with the old `appendFileSync`/`writeFileSync` (which issued no explicit `fsync`): durable across an app/process crash with the same OS-crash/power-loss window; `synchronous=FULL` is a stronger-than-current option, not taken. Entities are `(id, json-blob)` rows (the types are open/nested `unknown`, so a blob is the only faithful round-trip); `put*` is a single-row upsert (the O(1)-write property of ADR-020, kept); events are a `(sid, seq, json)` table replayed ordered. A corrupt/non-database file is quarantined to `.corrupt` and reopened fresh (no crash-loop), mirroring the old catalog recovery. The old `SAFE_ID` filename guard is dropped (no per-sid files) — **all** events now persist (previously unsafe-id events were memory-only), a strict improvement.

**主张。** MA 资源 catalog(agents / environments / sessions)与 per-session 事件日志从 jsonl+catalog 文件(ADR-020)迁到嵌入式 **SQLite**(`bun:sqlite`,零新依赖),存于 `<dataDir>/ma.sqlite`(无 `dataDir` 时 `:memory:`)。引擎跑 **WAL + `synchronous=NORMAL`**——与旧的 `appendFileSync`/`writeFileSync`(都不显式 `fsync`)apples-to-apples:扛得住 app/进程崩溃、OS 崩溃/断电窗口相同;`synchronous=FULL` 是更强选项、未取。实体是 `(id, json-blob)` 行(类型开放/嵌套 `unknown`,blob 是唯一忠实往返);`put*` 是单行 upsert(保 ADR-020 的 O(1) 写特性);事件是 `(sid, seq, json)` 表、有序重放。损坏/非数据库文件被隔离到 `.corrupt` 并重开新库(不崩溃循环),沿用旧 catalog 恢复。旧 `SAFE_ID` 文件名守卫去掉(无 per-sid 文件)——**所有**事件现在都持久化(此前 unsafe-id 事件仅在内存),严格改进。

**Write-through cache (load-bearing).** The in-memory `Map`s are kept as a **write-through cache**, not a second source of truth: `get*` returns the cached object *reference*, so the server's in-place mutation (`makeSink` advancing `session.status` without a re-`putSession`) is observed by a later GET — exactly the old in-memory behavior. Deserializing fresh on every `getSession` would have silently regressed this. SQLite is the durable backing; every `put*`/`appendEvent` writes it synchronously.

**写穿缓存(承重)。** 内存 `Map` 作为**写穿缓存**、非第二真相源:`get*` 返回缓存对象*引用*,故 server 的就地改动(`makeSink` 推进 `session.status` 而不 re-`putSession`)被后续 GET 观察到——正是旧内存行为。每次 `getSession` 反序列化新对象会静默回归此点。SQLite 是durable后端;每个 `put*`/`appendEvent` 同步写它。

**ULID ids.** Production ids become hand-rolled **ULID** (`${prefix}_${ulid()}`, zero-dep, Crockford base32, monotonic within a millisecond, injectable clock/entropy for deterministic tests) — globally unique without per-process bookkeeping, so no collision across a restart. `makeIdGen(salt?)` keeps the deterministic counter for the `salt` (test-only) path; production passes no salt.

**ULID id。** 生产 id 改为手写 **ULID**(`${prefix}_${ulid()}`,零依赖,Crockford base32,毫秒内单调,时钟/熵可注入以确定化测试)——无每进程簿记即全局唯一,故重启无碰撞。`makeIdGen(salt?)` 为 `salt`(仅测试)路径保留确定性计数器;生产不传 salt。

**On by default + ephemeral.** Persistence is on by default (`MA_DATA_DIR ?? $HOME/.managed-agents`), wired into `main.ts` and the composed listener; `MA_EPHEMERAL=1` opts out to an in-memory store (tests/CI).

**默认开 + ephemeral。** 持久化默认开(`MA_DATA_DIR ?? $HOME/.managed-agents`),接进 `main.ts` 与合成 listener;`MA_EPHEMERAL=1` 退回内存存储(测试/CI)。

**Boot reconciliation.** A non-terminal **cloud** session reloaded from disk has no live child (it died with the old process), so `reconcileOnBoot` transitions it to honest-terminal and records a `session.status_terminated` event — a reconnecting client observes closure and `POST .../events` answers 409, not a bare 404. **Bridge** sessions are left to the lease-reclaim queue (ADR-013/019); a missing env defaults to terminate, never throws. This is the boot-side complement of ADR-019's shutdown contract (which stops children but does not persist a terminal status).

**Boot 对账。** 非终态 **cloud** session 从盘重载后无活动 child(随旧进程死),故 `reconcileOnBoot` 将其转为诚实终态、记一条 `session.status_terminated` 事件——重连客户端观察到闭合、`POST .../events` 答 409 而非裸 404。**Bridge** session 留给租约回收队列(ADR-013/019);env 缺失默认终止、绝不抛错。这是 ADR-019 关停契约的 boot 侧补集(关停停 child 但不持久化终态)。

**Why.** ADR-013 makes "survives restarts" a defining property; the shipped stack failed it silently (durable code, never-wired entrypoint). SQLite over Redis: single-node posture (North Star) rules out the distributed case Redis is for; Redis would regress durability (RDB loss window) or match jsonl (AOF-always) while adding a daemon dependency against ADR-017's zero-heavyweight-deps posture. SQLite over "wire jsonl now, migrate later": the persistence layer is touched once, on the final substrate — and because persistence was never wired, there is no production file-store data to migrate. Full rationale in spec §7.

**为何。** ADR-013 把「扛得住重启」立为定义性属性;交付的栈静默违反它(durable 代码、从未接线的入口)。SQLite 胜 Redis:单机定位(北极星)排除 Redis 面向的分布式场景;Redis 会倒退durability(RDB 丢失窗口)或打平 jsonl(AOF-always)、还加一个 daemon 依赖、违 ADR-017 零重依赖姿态。SQLite 胜「先接 jsonl、以后迁」:持久层只碰一次、在最终底座上——且因持久化从未接线,没有生产文件数据要迁。完整理由见 spec §7。

**Realized in:** commits `57ae4dd` (ULID + `makeIdGen(salt?)`), `a849d0a` (SQLite Store + write-through cache), `463e619` (boot reconciliation + ULID in production), `9757dbd` (entrypoint wiring, default-on). Verified: full suite green (80 pass, +5 reconcile), and a ULID-id agent survives a `bun run start` restart end-to-end.

**落地于:** 提交 `57ae4dd`(ULID + `makeIdGen(salt?)`)、`a849d0a`(SQLite Store + 写穿缓存)、`463e619`(boot 对账 + 生产 ULID)、`9757dbd`(入口接线、默认开)。已验证:全测绿(80 pass、+5 对账),ULID id 的 agent 端到端扛过 `bun run start` 重启。
