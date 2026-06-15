# 存储抽象层设计（neighbors）

- 日期：2026-06-16
- 状态：草案 / 待审
- 驱动力：**引入存储抽象本身**。Redis 是「证明接缝后端无关」的第二实现，并要求是**完整运行时**（含跨机）。

---

## 1. 背景与现状

`neighbors` 是零依赖（`node:`-only）、无守护进程、install-by-copy、maildir 风格的**跨会话消息系统**。多个 Claude Code 会话（各自独立 OS 进程）在同一文件系统上竞争，正确性来自 POSIX 原子原语：

- `O_EXCL`/`wx` 独占创建 → 锁获取（`common/lib/locks.mjs:74`）
- 原子 `rename` → 消息发布（tmp→final，`store.mjs:10`）、偷锁捕获-rename（`locks.mjs:42`）
- maildir `new`→`cur` 移动 → 每会话已读跟踪（`store.mjs:24`）
- `readdir` 扫描 → 列消息/锁/状态
- `fs.watch` → idle-watcher 阻塞唤醒（`watch.mjs`）
- `process.kill(pid,0)` + 平台会话注册表 → liveness（`sessions.mjs`）

## 2. 目标与非目标

**目标**
- 把持久化拆成**按语义集分立的多个端口**（非统一接口），领域逻辑留在端口之上、与后端无关。
- 提供两个后端：FS（单机默认、零依赖）与 Redis（完整运行时，**含跨机**）。
- 用**契约测试**证明两后端满足同一行为契约。

**非目标**
- 不追求强一致事务；保持现有「幂等再投递」弱保证（见 §5.1）。
- 不改变 MCP 工具的对外语义与消息格式。
- 不把 ULID 生成、资源规范化、锁哈希等领域算法下沉进适配器（留在端口之上）。

## 3. 已确认决策

| # | 决策 |
|---|---|
| D1 | 驱动力 = 抽象本身；FS 单机默认，Redis 第二实现证明接缝 |
| D2 | **多个分立端口**（每语义集一个），不做统一 `Store` 接口 |
| D3 | Redis 客户端 = `optionalDependency` + 动态 `import()`；FS 路径保持零依赖 |
| D4 | 两阶段：阶段 1 FS 入接缝跑绿契约；阶段 2 Redis |
| D5 | 端口**全异步**（Promise） |
| D6 | Redis 必须是**完整运行时**：idle 唤醒、GC 都在 Redis 上工作 |
| D7 | **含跨机**：liveness 从 `process.kill` 改为 `beat_ts` 新鲜度判定，跨机硬门解除 |

## 4. 四个端口

每个端口由**语义原语**定义，绝不暴露 FS 动词。`canonicalizeResource`/`lockId`/`ulid()` 等领域算法在端口**之上**计算后把结果传入。

### 4.1 `MessageStore`（广播 + 信箱）
```
publish(channel, msg): Promise<void>          // 追加，ULID 有序，原子+持久
list(channel): Promise<msg[]>                 // 升序；逐条 parse，坏记录跳过，永不抛
maxId(channel): Promise<string|null>          // 游标基线
claim(alias, id): Promise<boolean>            // 信箱 new→cur；单一胜出者；盖 claimed_ts
```
- `channel = {kind:'broadcast'} | {kind:'inbox', alias, box:'new'|'cur'}`
- **`box` 是一等寻址维**：跨进程的 channel pump 读 `cur`（`channel-server.mjs`），claim 后消息须在 `cur` 仍可列。`maxId` 支持 inbox 的 new∪cur 联合（`maxInboxId`，`deliver.mjs:54`）。
- 契约：`list` **逐成员 parse + try/catch 跳过**坏记录、**永不抛**（一条坏 JSON 不得让整次 `ZRANGE`/`readdir` 返空——否则未读全失或误授锁，见 §5.4）。

### 4.2 `LockStore`（仅存储原语）
```
tryCreate(id, rec): Promise<boolean>          // 不存在才建。唯一胜出仲裁就在这。FS:wx  Redis:SET NX
read(id): Promise<rec|null>
list(): Promise<Array<{id, ...rec}>>          // 逐条跳坏、永不抛
remove(id): Promise<void>                      // release（持有者删）
steal(id, guard?): Promise<void>               // 幂等「确保消失」；按 guard 身份 compare-and-delete
```
- 领域逻辑（重叠检测、`reclaimable`、verify-min 总序）留在 `locks.mjs`，在端口之上。
- **`steal` 不是单一胜出者**（撤销「DEL==1」的错误等价）：定义为幂等「确保 id 消失」。`guard`（如 `acquired_ts`/`holder_alias`）使其成为**compare-and-delete**——只删与观测一致的那一代记录，绝不删一个刚被 `tryCreate` 重新获取的活锁（见 §5.2）。FS：捕获-rename（带身份校验）；Redis：Lua `if GET matches guard then DEL`。
- 单一胜出**只由 `tryCreate`（O_EXCL ≡ SET NX）仲裁**。

### 4.3 `KVStore`（游标/self/status/chan/cont）
```
get(key): Promise<obj|null>
put(key, obj): Promise<void>                   // 整记录原子覆盖（last-writer-wins）
patch(key, fields): Promise<void>              // 字段级更新（beat 等 RMW 用；Redis:HSET）
casNumber(key, field, expect, next): Promise<boolean>  // 单调游标/计数用
incr(key, field): Promise<number>              // 续跑链计数（Redis:HINCRBY）
delete(key): Promise<void>
list(namespace): Promise<Array<{id, obj}>>     // self/status 扫描；FS:readdir  Redis:SCAN/维护集合
```
- `key = {ns, id}`，`ns ∈ self|cursor|chan|cont|status`。
- **不要把 `.self`/游标/链建模成 get→modify→put**：`beat` 用 `patch`，游标推进用 `casNumber`（单调），续跑链用 `incr`（见 §5.3）。

### 4.4 `WatchPort`（阻塞等待变更）
```
waitForChange(targets, {signal, timeoutMs}): Promise<'change'|'timeout'>
```
- `targets` = 关注的 channel/key 集合（如本会话 inboxNew + broadcast）。
- FS：`fs.watch` 这些目录（现状 `watch.mjs`）。
- Redis：**keyspace 通知**（`ZADD`/`SET` 自动触发，无需改 `publish` 领域逻辑）或 `XREAD BLOCK`；要求服务端 `notify-keyspace-events` 开启（配置门，连接时探测，缺失则 `diag` 警告并回退轮询）。
- `idle-rewake.mjs` 的 `runWatcher` 从直接 `fs.watch` 改为 `await getWatchPort().waitForChange(...)`。

## 5. 硬正确性规则（来自对抗性评审）

### 5.1 异步化不是「零行为变更」——需进程内串行化 + 端口层原子原语
现有正确性依赖**进程内 run-to-completion**：单线程 V8 里 `readdirSync→renameSync` 之间无任何本进程代码插入。改 `await` 后，每个 await 成让步点，同进程在飞续体（`run_in_background` watcher、并发钩子、微任务）会交错，击穿三处：

- **`lockAcquire` verify-min**（`locks.mjs:74→77`）：create 与 re-list 间让步 → 重叠锁双授予/双退避。
- **`commit()` 游标 max-merge**（`deliver.mjs:25-26`）：RMW 非 CAS → 同 sid 交错使游标回退、广播重投。
- **钩子 emit-after-commit**：`commit` 变 async 后漏 `await` 或 `process.exit()` 抢先 → 消息已 `decision:block` 注入却未标记已读 → 每次 Stop 无限重投。

**对策**（强制）：
1. **每 sid / 每资源类的进程内 async 互斥**：`lockAcquire` 全程、`commit()` 全程在互斥内串行，禁止与同类操作交错。
2. **端口层原子原语**：游标推进用 `casNumber`（单调，只升不降）；续跑链用 `incr`；`beat` 用 `patch`。
3. **钩子纪律**：所有存储 settle **必须在终端 `stdout.write` 之前 `await`**；`commit` 包 try/catch，失败则**不 emit 消息**（让其完整再投递而非「展示却未提交」）；**禁止 `process.exit()` 抢占未决写**。

### 5.2 `steal` = compare-and-delete，非裸 DEL
裸 `DEL`/无身份 rename 会删掉「检查为陈旧→其间持有者复活重 beat→」后的**活锁** → 两写者进同一资源。`steal(id, guard)` 必须按 `acquired_ts`/`holder_alias` 身份校验后才删。`gcLocks` 同理。

### 5.3 RMW 全部消灭
- `heartbeat.beat`（`heartbeat.mjs:10`）：`patch({beat_ts,state})`，不整记录 get-modify-put（否则并发 beat 互相吞 `state`/撞 SessionStart 写的 `alias`）。
- `cursor` 推进：`casNumber(..., expect=persisted, next=max)`，单调。
- `contchain.bumpChain`（`contchain.mjs`）：`incr`，不 get/put（否则续跑 cap 安全阀少计 → 失控）。

### 5.4 排序与 ZSET：score 必须源自 ULID
ULID（官方 `monotonicFactory`，Crockford base32，48 位时间前缀）字典序 ≡ 生成序（同进程严格单调、时钟回拨安全，`ulid.mjs`）。广播游标 `m.id > cur.broadcast`、`maxId` 字符串比较均依赖此。
- Redis channel 用 **`ZADD 0 + ZRANGEBYLEX`**，member = `id\x00payload`（全等 score 下按 member 字典序 = ULID 序）；**或** score = **解码 ULID 48 位时间前缀**。
- **绝不**用独立时钟（`Date.now()` at publish）作 score——否则 ZSET 序与 KV 游标的字符串序成两个真相源 → 漏投/重投。
- 契约测试：同毫秒两 ULID，断言 `list()`/`maxId()` 顺序与 FS 字节序逐字一致。

### 5.5 弱保证作为跨后端契约
`commit()` 的「游标(KV)写 + claim(Message)移」本就非原子；现状靠**幂等再收集**容错。契约测试须钉**最弱共同保证**：「partial-commit 后 re-collect 不丢不重」。防止 Redis 被「改得更原子」（MULTI 跨端口）而与 FS 发散。

## 6. 跨机 liveness 模型（D7）

**真相源 = `beat_ts` 新鲜度**（纯数据，跨机可用），不再以 `process.kill` 为准（跨机硬门解除）：
- `aliveState(alias)`：`now - lastBeatMs < heartbeatTtl` → ENGAGED；`< sessionDeadTtl` → AMBIGUOUS；否则 DEAD。
- **本机 PID 作快路径优化**：同机且 PID 已亡 → 立即 DEAD（保留即时本地崩溃检测）；跨机/无本机记录 → 退到 beat 新鲜度。PID **永不**作唯一裁决。
- `onlineAliases`/`sessions.mjs`：平台注册表 + PID 降级为「本机可选优化」；在线集合的真相源是 `.self`（KVStore）中 beat 新鲜的会话。
- 锁回收：崩溃远端会话的锁在 beat 超 `lockHoldTtl` 后可回收（`reclaimable()` 已有该分支，`locks.mjs:33`）——跨机下从「即时」变「等 TTL」，可接受。
- **新增配置** `SESSION_DEAD_TTL`（会话存活窗口；DEAD 判定）。
- **空闲保活**：无 PID 兜底，空闲会话须持续 beat（idle-watcher 期间也 beat，或心跳下限），否则「看着离线」。

**语义损失（如实记录）**：跨机看不到远端 PID，崩溃会话在 beat 变陈旧前看着仍活；失去「进程活但 idle/卡死」（AMBIGUOUS 原由 PID 提供）的精确区分。这是分布式 liveness 固有代价。

## 7. 寻址与跨机仓库身份

新增 `common/lib/storage/keys.mjs`：逻辑键 `{ns, id}`，复用 `paths.mjs` 校验（`assertAlias`/`assertSid`/`canonicalizeResource`）。

| ns | id | FS 落点 |
|---|---|---|
| `broadcast` | — | `broadcast/` |
| `inbox` | `<alias>`（含 new/cur） | `inbox/<alias>/{new,cur}` |
| `lock` | `<lockId>` | `locks/<id>.json` |
| `self`/`cursor`/`chan`/`cont` | `<sid>` | `.self`/`.cursors/*` |
| `status` | `<alias>` | `status/<alias>.json` |

- **FS 适配器**持有「根」= `neighborsDir()`（吸收 repo/worktree 作用域）。
- **Redis 适配器**持有前缀 `neighbors:{<repoKey>}:`。
- **跨机 `repoKey` 必须跨机稳定**：本地路径各异，故取根提交哈希（`git rev-list --max-parents=0 HEAD`）/ remote URL / 显式 `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`（显式优先）。

## 8. 适配器实现

**FS（阶段 1）**：把现 `store.mjs` 拆进 `storage/fs/{message,lock,kv,watch}.mjs`，`node:fs` 同步 API 包在 `async` 里（FS 永不阻塞网络，async 仅统一签名）。保持零依赖、可裸跑。

**Redis（阶段 2，动态 import）**：
- Message：ZSET（§5.4）；`claim` = Lua `ZREM new + ZADD cur`（原子单胜出，盖 `claimed_ts`）。
- Lock：`SET NX`/`GET`/`SCAN lock:*`/`DEL`；`steal` = Lua compare-and-delete（§5.2）。
- KV：`SET`/`GET`/`HSET`(patch)/`HINCRBY`(incr)/CAS-Lua/`DEL`；`list` 用维护的 ns 集合（`SADD` 索引）或 `SCAN`。
- Watch：keyspace 通知 / `XREAD BLOCK`（§4.4）。
- **往返预算**：`lockAcquire` 的 `listLocks × lastBeatMs × 16 重试` 在 Redis 上 pipeline 批量；加往返预算契约测试（每 acquire O(1) 摊还后端读）。

## 9. GC（两后端同构，显式 ts 驱动）

撤销 `statSync().mtimeMs` 依赖：
- `gcDeadSessions`：用 `.self` 内容 `beat_ts`（已在内容，`heartbeat.mjs:13`）。
- `gcInboxCur`：用 `claim` 盖的 `claimed_ts`（保留「按移入 cur 时间保留」语义）。
- `gcBroadcast`：已用游标水位线（无 mtime），走端口即可。
- 领域 GC 走端口 `list`+ts+`delete`，FS/Redis 行为一致、可契约测试；Redis 可额外叠 `EXPIRE` 作纵深防御，但**真相源是显式 ts**（否则两后端 GC 发散）。

## 10. 后端选择 / 配置 / 钩子降级

- `common/lib/storage/index.mjs` 导出 `getMessageStore()/getLockStore()/getKvStore()/getWatchPort()`（各单例）。
- 选择：`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`（默认 `fs`）、`..._REDIS_URL`、`..._NEIGHBORS_NAMESPACE`、`..._SESSION_DEAD_TTL`。
- 三端口独立 ⇒ 将来可按端口混搭后端；首版全局统一（YAGNI）。
- **钩子降级**：Redis 后端钩子惰性连接 + 紧超时 + try/catch；失败优雅降级（跳过依赖存储的动作、`diag` 写 stderr、**绝不抛异常卡死会话**）。PostToolUse 投递失败则本次不注入（消息仍在 Redis，下次取）；SessionStart 自登记 best-effort。

## 11. `watcher pidfile` 走抽象

`claimWatchPid`（`watch.mjs:23`，O_EXCL 单例守卫）经 LockStore/KVStore 落，Redis-only 部署不再偷偷依赖 FS。watcher 进程本身仍机器本地（唤醒本地会话），但状态落盘统一走抽象。

## 12. 阶段划分

**阶段 1 — 接缝 + FS（无 Redis）**
1. 定义四端口 + `keys.mjs` + 进程内 async 互斥工具。
2. 调用点改异步；消灭 RMW（§5.3）；`lockAcquire`/`commit` 串行化（§5.1）。
3. FS 适配器实现四端口；GC 改 ts 驱动（§9）；liveness 改 beat 化 + 本机 PID 快路径（§6）。
4. WatchPort FS 实现；`idle-rewake` 改走 WatchPort。
5. 更新 `build/build.mjs` 纳入 `storage/`；`bundle-freshness.test.mjs` 守新鲜。
6. **契约测试**每端口一套，FS 全绿；钉弱保证（§5.5）、同毫秒 ULID 序（§5.4）、list 跳坏永不抛（§5.4）、acquire 往返预算（§8）。
> 注：liveness PID→beat 是**有意的、可测的行为变更**，非「零变更」。其余对外语义不变。

**阶段 2 — Redis**
1. 动态 import 客户端；四端口 Redis 适配器（§8）；后端工厂接线。
2. 跨机 `repoKey` 身份（§7）；keyspace 通知配置门（§4.4）。
3. **同一套契约测试**跑 Redis（测试实例/可丢弃容器）全绿。
4. **双命名空间跨机集成测试**：两个 namespaced 客户端模拟两机，验证消息/锁/liveness/唤醒跨「机」可用。

## 13. 受影响文件（非穷举）

`common/lib/`：`store.mjs`→拆 `storage/`、`paths.mjs`、`locks.mjs`、`deliver.mjs`、`cursor.mjs`、`chancursor.mjs`、`contchain.mjs`、`heartbeat.mjs`、`sessions.mjs`、`status.mjs`、`gc.mjs`、`watch.mjs`、`send-core.mjs`、`identity.mjs`。
脚本/钩子：`idle-rewake.mjs`、`on-post-tool-use.mjs`、`on-stop.mjs`、`session-start`、`watcher-run.mjs`。
MCP：两个 server + `*.bundle.mjs`；`build/build.mjs`；`package.json`（optionalDependency）。
测试：新增 `tests/contract/*`；既有并发/锁/投递测试随异步签名更新。

## 14. 风险与回退

- 异步化波及面广（函数颜色传染）；缓解：分阶段、契约测试先行、保持对外语义。
- 跨机 liveness 牺牲即时崩溃检测；缓解：本机 PID 快路径 + 合理 `SESSION_DEAD_TTL`。
- Redis 不可达；缓解：钩子优雅降级、FS 仍为默认。
- 回退：后端开关默认 `fs`，Redis 出问题可即时切回，FS 路径全程零依赖不受影响。
