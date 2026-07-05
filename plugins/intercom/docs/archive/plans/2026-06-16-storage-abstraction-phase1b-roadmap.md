# Plan 1B — Consumer Cutover to Storage Ports (Roadmap)

> ⚠️ **已归档·时点快照(仅供溯源)。** 本路线图把每个既有消费者从裸 `store.mjs`/`paths.mjs` FS 原语切换到 Plan 1A 的 async 存储端口，并落地设计 spec 的行为变更（含 Win32/NTFS 加固）。
> **现状：部分沿用、部分被取代——「消费者全部 over 存储端口」主线已实现且当前，但本计划里针对 FS 后端的内容（Win32/NTFS 加固 H1/H2、`channelmark`/`chancursor`/`idle-rewake` 去重子系统、`writeSelf` FS 直写）随 FS 后端整体删除而不再适用。** 后续 Redis 成为唯一后端、FS 删除；idle-rewake/channelmark/chancursor 去重子系统已随 channel-centric 架构删除；端口由 5 降为 6。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代：FS/Win32 加固、`channelmark`/`chancursor`/`idle-rewake`/`DELIVERY_MODE` 去重、`common/lib/`→`plugins/intercom/lib/`、`docs/superpowers/`→`docs/archive/`。

> **Status:** roadmap / decomposition. Each milestone below becomes its OWN bite-sized executable plan (authored just-in-time, like 1A), because later milestones bind to interfaces earlier ones finalize. This file is the sequencing contract, not the step-by-step.

**Goal:** Rewire every existing consumer off the raw `store.mjs`/`paths.mjs` FS primitives and onto the five async storage ports from Plan 1A, landing the intentional behavior changes from the design spec — without losing golden-puma's committed de-dup semantics, and hardening the FS layer for Win32 (jade-vole's real-NTFS findings).

**Isolation:** Executed in git worktree `feat/storage-1b` (branched from local HEAD `8a068bb`, which contains 1A + golden-puma's de-dup). Independent index ⇒ no collision with `main`. Merge back when green; notify golden-puma before they resume lock/reply work.

**Spec:** `docs/archive/specs/2026-06-16-storage-abstraction-design.md` (§5 correctness rules, §6 liveness, §6c addressability, §9 GC, §7a alias claim).

---

## HARD CONSTRAINT — preserve golden-puma's committed de-dup semantics

These behaviors live in files this plan refactors. Carry them through verbatim in effect; do NOT dedupe them away. Lock each with a test in its milestone.

| Behavior | Where (current) | Milestone that touches it |
|---|---|---|
| `channelmark.mjs`: `writeChannelLive(sid,mode)` / `channelLive(sid)` / `channelMode(sid)` (mtime-TTL marker carrying delivery mode) | `common/lib/channelmark.mjs` + `scripts/lib` mirror | M5 (watch/idle), M6 (hooks) |
| `chancursor.mjs`: `.chan.json` has `broadcastBase`/`inboxBase`; `channelPushed(sid,m)` = `base < id ≤ cursor` | `common/lib/chancursor.mjs` | M1 (KV) |
| `idle-rewake.mjs`: `deliveryMode()!=='hooks' && channelLive(sid)` → `exit 0` yield, **before `claimWatchPid`** | `plugins/neighbors/scripts/idle-rewake.mjs` | M5 |
| hooks: when `channelMode(sid)==='channel'`, filter display by `channelPushed`, **inject only non-pushed but still commit ALL**; Stop blocks per display | `on-post-tool-use.mjs` / `on-stop.mjs` | M6 |
| `channel-server.mjs`: write live marker + one-shot baseline during operation | `plugins/neighbors-channel/mcp/channel-server.mjs` | M4 |
| `config.deliveryMode()` (auto/channel/hooks) | `common/lib/config.mjs` | read-only, untouched |

## HARD CONSTRAINT — Win32/NTFS hardening (jade-vole, exp/win-fs-poc/FINDINGS.md)

Current runtime is WSL2/ext4 (POSIX — correct as-is); these make the FS backend portable to native Win32 NTFS. Each gets a contract test; POSIX path is zero-cost (never enters the retry/marker-contention branch).

- **H1 — `claim` single-winner:** Win32 `rename(from→to)` is NOT a reliable single-winner (8 concurrent renames all return OK, 1 lands) → `moveMessage`-based claim double-delivers. Fix: arbitrate with O_EXCL claim-marker (`createJsonExclusive` on `cur/<id>` or a marker), rename only moves the payload. (Touches FS `MessageStore.claim` — 1A adapter.)
- **H2 — `atomicWriteJson` rename EPERM:** on Win32, `rename(tmp→dest)` throws EPERM/EACCES/EBUSY when a neighbor is reading `dest`. Affects KV put/patch/incr, beat, claimed_ts. Fix: short backoff-retry around the rename. (Touches `store.mjs`.)
- Doc: add a "Windows 注意事项" section to the spec; reiterate "don't put neighbors dir on `/mnt/c` (9p `replace` is non-atomic to readers)".

---

## The async-coloring principle (why milestones are vertical slices)

Making a leaf storage call `async` ripples up to its callers, up to the entry points (MCP tool handlers — already async; hooks — must become async). So each milestone converts a **whole connected component leaf→entry in one go**, keeping `npm test` green at every milestone boundary. The §5.1 in-process `withKeyLock` serialization and the §5.3 CAS/INCR primitives (already in 1A) are applied at the call sites here.

---

## Milestones (ordered; each = its own plan, each ends with full suite green)

### M0 — Win32 store hardening (H1+H2) + spec note  *(safe warm-up, no async ripple)*
- `store.mjs`: `atomicWriteJson` rename → EPERM/EACCES/EBUSY backoff-retry (H2).
- FS `MessageStore.claim` (`storage/fs/message.mjs`): O_EXCL claim-marker arbitration (H1), rename as move-only.
- Contract tests: concurrent-claim single-winner (simulated), write-under-read retry path.
- Spec: append "Windows 注意事项".
- Adapter/store-internal only — no consumer change; existing suite must stay green.

### M1 — KV-backed small docs  *(cursor / chancursor / contchain)*
- `cursor.mjs` → `KVStore` (`ns:cursor`), `writeCursor` via `casNumber` (monotonic broadcast, §5.3).
- `chancursor.mjs` → `KVStore` (`ns:chan`) **preserving** `broadcastBase`/`inboxBase` + `channelPushed` (golden-puma).
- `contchain.mjs` → `KVStore.incr` (`ns:cont`, §5.3).
- Callers become async: `deliver.collectUnread/commit`, `channel-server.pump`, `on-stop`, `gc` — converted in this slice's ripple; `commit` wrapped in `withKeyLock(\`sid:${sid}\`)` (§5.1).
- Tests: update `cursor`/`chancursor`/`contchain`/`condwatch` tests to async; add the cursor-monotonic-CAS + `channelPushed` preservation tests.

### M2 — MessageStore cutover + `_order` token migration
- `send-core.mjs`, `deliver.mjs` (collectUnread/hasUnread/hasReply/maxInboxId/hasFromAfter), `channel-server.pump` → `MessageStore` (publish/list/maxId/claim).
- Ordering moves to `_order` token (FS = id); cursors/`maxInboxId`/`sinceId` compare `_order` (§5.4). (Redis seq is Plan 2.)
- Tests: deliver/request-reply/integration suites to async; ordering-via-`_order` test.

### M3 — LockStore cutover + lease + acquire serialization
- `locks.mjs` → `LockStore` (tryCreate/read/list/remove/steal); add random `lease` (randomUUID) to records; `steal`/`remove` lease-guarded (§5.2); `lockAcquire` whole-loop wrapped in `withKeyLock(\`lockclass:${id}\`)` (§5.1 verify-min serialization).
- Callers async: lock MCP tool handlers; `lockFree`/`lockHolder` (→ M5 watcher predicate).
- Tests: `locks`/`lockprims`/`lock-tools`/`concurrency` to async; ABA + verify-min-no-double-grant tests.

### M4 — LivenessStore + enumeration inversion + addressability decoupling
- `heartbeat.mjs` → `LivenessStore` (beat via patch, freshness, listFresh).
- `sessions.mjs`: `onlineAliases` enumerates `LivenessStore.listFresh()` + beat-gate, **PID only as same-machine fast-path** (§6.0 inversion); keep `activeSessions` for the local fast-path.
- §6c: `send-core` online-gate, orphan-guard, delivery gate on `aliveState != DEAD` (wide window), not ENGAGED.
- `channel-server.mjs`: preserve live-marker + baseline (golden-puma).
- Tests: `heartbeat`/`sessions`/`identity` to async; addressability (`!=DEAD` reachable) test; enumeration-without-PID test.

### M5 — WatchPort cutover + ambient beat  *(watch / idle-rewake / watcher-run)*
- `watch.mjs` `runCondition`/`runWatcher` → `WatchPort.waitForChange` (predicate/onTick/why).
- `idle-rewake.mjs`: preserve `channelLive` yield before `claimWatchPid` (golden-puma); async.
- `watcher-run.mjs`: ambient watcher adds `beat` in onTick (§6b); transient modes keep beats.
- `claimWatchPid` machine-scoped guard (§11): `{machineId, pid}`.
- Tests: `watch`/`watcher-transient-pidfile`/`idle-rewake`/`condwatch` to async; ambient-beat + channelLive-yield tests.

### M6 — GC + alias atomic claim + hooks async discipline + bundles
- `gc.mjs`: ts/wide-window (§9), `claimed_ts`/mtime-fallback, `gcBroadcast` `!=DEAD` watermark, `gcDeadSessions` reaps alias-claim key.
- `identity.mjs`: alias atomic claim via `LockStore.tryCreate({ns:'alias'})` (§7a).
- Hooks `on-post-tool-use`/`on-stop`/`session-start`: async discipline — await-before-emit, no `process.exit()` over pending writes (§5.1); **preserve `channelMode` display-filter + commit-all** (golden-puma).
- `build/build.mjs`: include `storage/` in `scripts/lib` assembly + bundles; `bundle-freshness` test.
- Tests: `gc`/`hook-*`/`bundle-freshness`/`plugin-assets` to async; alias-claim race + gc-no-lost-unread tests.

### M7 — Full green + merge prep
- `npm test` all green; `npm run build` OK; coverage ≥ baseline.
- Notify golden-puma; merge `feat/storage-1b` → `main`.

---

## Sequencing rationale
M0 first (isolated, de-risks pipeline). M1→M2 (KV before Message, since cursors/baselines are KV the Message layer reads). M3 (locks) independent of M1/M2, can run anytime after M0 but before M5 (watcher predicate). M4 (liveness) before M5 (watcher beat depends on LivenessStore) and feeds M3's `reclaimable` (keep PID fast-path until M4 lands the beat truth-source). M6 last (hooks + bundles tie everything; GC depends on liveness wide-window from M4 and alias from §7a). M7 merge.

## Per-milestone plan files (authored at execution time)
`docs/archive/plans/2026-06-16-storage-1b-m{N}-<slug>.md`

---

## STATUS: COMPLETE（Plan 1B 已交付）

- **已合入 `main`（`d604b39`），298/298 全绿，build 干净。** M0–M7 全部完成（所有 consumer 切到 5 个 async storage 端口 + Win32 加固 + liveness §6.0 倒置 + watcher 机器域 pidfile + bundle 装配）。
- **tmp-leak 已修**（`atomicWriteJson`/`renameWithRetry` 在最终 throw 前 `unlinkSync(tmp)`，commit `0835bf7`）。
- **M6 中提到的 §7a 别名原子认领 + gcDeadSessions 回收别名键，实际推迟到了 Plan 2**：别名原子认领已在 Plan 2 P6.3 完成（`common/lib/alias-claim.mjs`，自愈式）；gc 的后端无关化在 Plan 2 后续「生产收尾」里做（见 phase2 roadmap）。
- **已知缺陷（Plan 1B/2 遗留，生产收尾中修复）**：M4 的 LivenessStore 适配器已交付并契约证明，但**消费者播种路径 `writeSelf` 未端口化**（仍 FS 直写 `.self`）→ Redis 后端下生产环境 self 记录不落 Redis、liveness 全空。修复（writeSelf/readSelf → KVStore ns `self`）在 phase2 「生产收尾」A 步进行。详见 `2026-06-16-storage-abstraction-phase2-redis-roadmap.md`。
