# 存储抽象层设计（neighbors）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定下「按语义集分立的多端口存储抽象」，并以 FS（默认）+ Redis（第二实现证明接缝）两后端、允许按端口混搭。
> **现状：部分沿用、部分被取代——6 端口抽象已实现且仍为当前设计（现为 `MessageStore`/`RoomStore`/`SessionStore`/`AliasStore`/`LockStore`/`WatchPort` 六端口，本文的 `KVStore`/`LivenessStore` 已分别降为内部 `kvbase` 与并入 `SessionStore`）；但「FS 后端 + 按端口混搭后端选择层」整体已删——Redis 成唯一后端（跨机·原生 pub/sub），`STORAGE_BACKEND` 退为「redis 地址内联旋钮」而非后端开关。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §5 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 本文涉 FS 适配器、D8 按端口混搭、`common/lib/storage/` 路径、`neighbors`/`邻居`/`peer:` 命名等均已过时（现 `plugins/intercom/lib/storage/`、概念「同伴」、键前缀 `intercom:{<ns>}:`）。

- 日期：2026-06-16
- 状态：草案 / 待审（已并入两轮对抗性评审）
- 驱动力：**引入存储抽象本身**。Redis 是「证明接缝后端无关」的第二实现，并要求是**完整运行时**（含跨机）。

---

## 1. 背景与现状

`neighbors` 是零依赖（`node:`-only）、无守护进程、install-by-copy、maildir 风格的**跨会话消息系统**。多个 Claude Code 会话（各自独立 OS 进程）在同一文件系统上竞争，正确性来自 POSIX 原子原语：

- `O_EXCL`/`wx` 独占创建 → 锁获取（`common/lib/locks.mjs:74`）
- 原子 `rename` → 消息发布（tmp→final，`store.mjs:10`）、偷锁捕获-rename（`locks.mjs:42`）
- maildir `new`→`cur` 移动 → 每会话已读跟踪（`store.mjs:24`）
- `readdir` 扫描 → 列消息/锁/状态
- `fs.watch` → idle 唤醒（`watch.mjs`、`channel-server.mjs`）
- `process.kill(pid,0)` + 平台会话注册表 → liveness（`sessions.mjs`）

## 2. 目标与非目标

**目标**
- 把持久化拆成**按语义集分立的多个端口**（非统一接口），领域逻辑留在端口之上、与后端无关。
- 提供 FS（单机默认、零依赖）与 Redis（**完整运行时，含跨机**）两后端，**且允许按端口混搭**。
- 用**契约测试**证明两后端满足同一行为契约；用**跨机集成测试**证明 Redis 跨机可用。

**非目标**
- 不追求强一致事务；保持现有「幂等再投递」弱保证（§5.5）。
- 不改变 MCP 工具对外语义与消息格式。
- 不把 ULID 生成、资源规范化、锁哈希、别名分配等领域算法下沉进适配器（留在端口之上）。
- **共享 FS 跨机**（NFS 等）下的 liveness **不支持**（见 §6a 时钟权威）。

## 3. 已确认决策

| # | 决策 |
|---|---|
| D1 | 驱动力 = 抽象本身；~~FS 单机默认，Redis 第二实现证明接缝~~（现：FS 后端已整体删除，Redis 是唯一后端） |
| D2 | **多个分立端口**（每语义集一个），不做统一 `Store` 接口 |
| D3 | Redis 客户端 = `optionalDependency` + 动态 `import()`；FS 路径保持零依赖 |
| D4 | 两阶段：阶段 1 FS 入接缝跑绿契约；阶段 2 Redis |
| D5 | 端口**全异步**（Promise） |
| D6 | Redis 必须是**完整运行时**：idle 唤醒、GC 都在 Redis 上工作 |
| D7 | **含跨机**：liveness 从 `process.kill` 改为 `beat` 新鲜度判定；跨机硬门解除 |
| D8 | ~~**从一开始允许按端口混搭后端**（如 FS 锁/KV + Redis 消息）~~（现：FS 后端已删，无混搭、无后端选择层，恒 Redis） |

## 4. 五个端口

每个端口由**语义原语**定义，绝不暴露 FS 动词。`canonicalizeResource`/`lockId`/`ulid()`/别名分配等领域算法在端口**之上**计算后把结果传入。

> 端口划分：消息、锁、KV、Watch（阻塞等待）、**Liveness（存活，§4.5）**。Liveness 独立成端口，因为其「时间权威」语义（§6a）与 KV 截然不同，且是 D7 跨机的核心。

### 4.1 `MessageStore`（广播 + 信箱）
```
publish(channel, msg): Promise<void>          // 追加，ULID 有序，原子+持久
list(channel): Promise<msg[]>                 // 升序；逐条 parse，坏记录跳过，永不抛
maxId(channel): Promise<string|null>          // 游标基线
claim(alias, id): Promise<boolean>            // 信箱 new→cur；单一胜出者；盖 claimed_ts
```
- `channel = {kind:'broadcast'} | {kind:'inbox', alias, box:'new'|'cur'}`
- **`box` 是一等寻址维**：跨进程 channel pump 读 `cur`（`channel-server.mjs:56`），claim 后须在 `cur` 仍可列。`maxId` 支持 inbox new∪cur 联合（`maxInboxId`，`deliver.mjs:54`）。
- **契约**：`list` 逐成员 parse + try/catch 跳坏、**永不抛**（一条坏 JSON 不得让整次 `ZRANGE`/`readdir` 返空——否则未读全失或误授锁，§5.4）。
- **排序令牌 = 后端赋的 `seq`，与身份解耦**（§5.4）：ULID 仍是**身份/幂等键**（文件名、`reply_to`、`shortRef` 只等值比较）；**有序性由 `seq` 承载**。`publish` 返回/记录该 `seq`；`list`/`maxId`/游标全在 `seq` 空间比较。
- **claim 定位（Redis）**：ZSET `score = seq`、`member = 完整 ULID`（身份）；读端 `ZRANGEBYSCORE`；payload 存 id-keyed `HASH`（含 `seq`）。`claim` = Lua `ZREM new + ZADD cur(原 seq) + HSET claimed_ts`，原子单胜出，**seq 随消息带入 cur**（保 cur 内有序）。

### 4.2 `LockStore`（仅存储原语）
```
tryCreate(id, rec): Promise<boolean>          // 不存在才建。唯一胜出仲裁就在这。FS:wx  Redis:SET NX
read(id): Promise<rec|null>
list(): Promise<Array<{id, ...rec}>>          // 逐条跳坏、永不抛
remove(id, lease): Promise<void>               // release：按 lease 守护删（持有者）
steal(id, lease): Promise<void>                // 幂等「确保消失」；按 lease compare-and-delete
```
- 领域逻辑（重叠检测、`reclaimable`、verify-min 总序）留在 `locks.mjs`，在端口之上。
- **`lease` = 每次获取盖的随机 nonce**（`randomUUID()`，存进 rec）。`steal/remove` 按 `lease` 而非 `acquired_ts+alias` 守护——后者在「release+同毫秒重取同别名」下不唯一，会 ABA 删活锁（§5.2）。
- `steal` 非单一胜出者：定义为幂等「确保 id 的**这一代**消失」。FS：读 lease 校验后捕获-rename；Redis：Lua `if HGET lease == 期望 then DEL`。
- 单一胜出**只由 `tryCreate`（O_EXCL ≡ SET NX）仲裁**。
- **别名认领复用此端口**：注册时 `tryCreate(aliasKey, {sid})` 原子认领，撞则换名重试（§7a）。

### 4.3 `KVStore`（游标/self/status/chan/cont）
```
get(key): Promise<obj|null>
put(key, obj): Promise<void>                   // 整记录原子覆盖（last-writer-wins）
patch(key, fields): Promise<void>              // 字段级更新（Redis:HSET；FS:RMW-in-mutex）
casNumber(key, field, expect, next): Promise<bool>  // 单调游标
incr(key, field): Promise<number>              // 续跑链计数（Redis:HINCRBY）
delete(key): Promise<void>
list(namespace): Promise<Array<{id, obj}>>     // self/status 扫描；FS:readdir  Redis:SCAN/维护集合
```
- `key = {ns, id}`，`ns ∈ self|cursor|chan|cont|status`。
- **不要 get→modify→put**：`beat` 用 `patch`（否则并发 beat 吞 `state`/撞 SessionStart 写的 `alias`）；游标推进用 `casNumber`（单调）；续跑链用 `incr`（§5.3）。

### 4.4 `WatchPort`（阻塞等待变更）—— 承载 `runCondition` 完整语义
```
waitForChange({targets, predicate, onTick, tickMs, timeoutMs, signal}): Promise<{why}>
//   why ∈ preexisting | change | timeout | session-gone | responder-gone | holder-gone | <早退原因>
```
- 不是裸通知原语：必须承载现 `runCondition`/`runWatcher`（`watch.mjs:52-104`）的全部：**arm 前预检 + arm 后复查**（闭合 TOCTOU，`watch.mjs:74`）、`onTick`（周期复查谓词 + **打拍 beat** + 早退判定，`watcher-run.mjs:40,58`）、`why` 枚举（`watcher-run.mjs:80-85` 按其分支）。
- **三套 idle 机制的保活归属**（§6b）：channels/rewake **无需** beat；watcher（ambient + transient）**需**在 `onTick` beat。ambient 当前不 beat（`idle-rewake.mjs`/`watcher-run.mjs:77`），beat 化后**须补上**。
- FS：`fs.watch` 这些 `targets`（现状）。
- Redis：**keyspace 通知**或 `XREAD BLOCK`，但有**连接间隙丢事件**——必须：① SUBSCRIBE 成功后**立即复查 predicate 一次**（镜像 `watch.mjs:74`，闭合 publish 落在「检查→订阅」之间的窗口）；② **轮询 `tickMs` 兜底常驻**（不只在 `notify-keyspace-events` 缺失时启用，而是即便通知开启也保留，兜断连/边沿丢失）。配置门：连接时探测 `notify-keyspace-events`，缺失则 `diag` 告警 + 纯轮询。

### 4.5 `LivenessStore`（存活，时间权威隔离）
```
beat(sid, fields): Promise<void>               // 刷新存活 + state；时间戳由「时间权威」盖（§6a）
freshness(sid): Promise<ageMs|null>            // 距上次 beat 的「权威时长」；null=无记录
listFresh(): Promise<Array<{sid, alias, ...}>> // 枚举存活记录（直接扫 self，非经 PID）
```
- 寄生 `.self`（与 KV `self` 同记录），但**时间语义独立**：`freshness` 必须用**单一时钟**算（§6a），不得跨机减墙钟。
- `onlineAliases`/`lastBeatMs`/`aliveState`/`reclaimable` 全部改读 `LivenessStore`，**不再经 `activeSessions()`(PID) 枚举**（§6 反转）。

## 5. 硬正确性规则（来自对抗性评审）

### 5.1 异步化不是「零行为变更」——需进程内串行化 + 端口层原子原语
现有正确性依赖**进程内 run-to-completion**：单线程 V8 里 `readdirSync→renameSync` 间无本进程代码插入。改 `await` 后每个 await 成让步点，同进程在飞续体（`run_in_background` watcher、并发钩子、微任务）会交错，击穿三处：
- **`lockAcquire` verify-min**（`locks.mjs:74→77`）：create 与 re-list 间让步 → 重叠锁双授予/双退避。
- **`commit()` 游标 max-merge**（`deliver.mjs:25-26`）：RMW 非 CAS → 同 sid 交错使游标回退、广播重投。
- **钩子 emit-after-commit**：`commit` 变 async 后漏 `await` 或 `process.exit()` 抢先 → 消息已 `decision:block` 注入却未标记已读 → 每次 Stop 无限重投。

**对策（强制）**：① 每 sid / 每资源类**进程内 async 互斥**，`lockAcquire`/`commit` 全程串行；② 端口层原子原语（游标 `casNumber` 单调、链 `incr`、beat `patch`）；③ **钩子纪律**：所有存储 settle **必须在终端 `stdout.write` 之前 `await`**；`commit` 包 try/catch，失败则**不 emit 消息**；**禁止 `process.exit()` 抢占未决写**。

### 5.2 `steal` = 按 lease 的 compare-and-delete（防 ABA）
裸 `DEL`/无身份 rename 会删「检查为陈旧→其间持有者复活/同别名同毫秒重取→」后的**活锁**。守护键必须是**每次获取盖的随机 `lease`**（`randomUUID()`），非 `acquired_ts+alias`（毫秒分辨率 + 别名复用 → 不唯一，ABA）。`gcLocks` 同理按 lease。单一胜出仍只由 `tryCreate` 仲裁。

### 5.3 RMW 全部消灭
- `heartbeat.beat`（`heartbeat.mjs:10`）：`patch`，不整记录 get-modify-put。
- `cursor` 推进：`casNumber(expect=persisted, next=max)`，单调。
- `contchain.bumpChain`（`contchain.mjs`）：`incr`。**说明**：当前是单写者（仅 Stop 钩子、per-sid，`contchain.mjs:5`），无既有竞态；改 `incr` 是为**消除 §5.1 异步让步点引入的新交错风险**的硬化，非修既有 bug。

### 5.4 排序：单权威逻辑序列（撤销 NTP 依赖）
排序令牌与消息身份**解耦**。ULID 仍为身份/幂等键（文件名、`reply_to`、`shortRef` 线程化——皆**仅等值比较**，不比大小）；**有序性改由 `seq` 承载**。

- **为何不需 Lamport/向量/HLC**：本架构所有因果边（广播→回复、请求→应答、`hasFromAfter` 的 read-then-write，`watcher-run.mjs:52`）**皆经共享存储写入**——存储是唯一同步点，写入到达序已支配全部因果序（无绕过存储的带外消息通道）。故单权威序列即足。
- **Redis**：publish Lua 内**单权威递增** `seq = INCR k; ZADD channel seq member; HSET payload`（原子、单 RTT、**intra-port 不违 §5.5**）；读端 `ZRANGEBYSCORE`。这同时**简化**了 ZSET（扔掉 `ZADD 0`/`ZRANGEBYLEX`/同毫秒字典序那套）。
- **FS**：单机单时钟，`seq` 由本机单调来源（计数器文件 CAS，或继续用墙钟 ULID 序——FS 不跨机、无 skew，二者皆可）。
- **令牌空间整体迁移**（半 ULID 半 seq 比较是 bug）：广播游标 `m > cur`（`deliver.mjs:15`）、`maxId`、**`maxInboxId`/`sinceId`（reply watcher 基线，`watcher-run.mjs:52`、`deliver.mjs:54`）**、展示排序、**`gcBroadcast` 水位与广播文件命名（`gc.mjs:28`，文件名也用 seq）** 全走 `seq`。线程化/去重（`reply_to`/文件名身份）不受影响。
- **failover seq 回退**：Redis failover/replica 提升可能回退重用 seq——缓解：计数器与消息**同一原子 Lua / 同一 AOF** 持久化，存活消息的 seq 必随之存活（不弱于 ULID 的静默时钟偏移，且为可检测事件）。
- **不引 HLC**；若日后要「有序又近真实时间」，把 score 升级为服务端 `TIME`-major + INCR-minor 平局，向后兼容、仍非 HLC。
- 契约测试：跨进程/跨机乱序到达下 `list()` 序 = `seq` 升序；同权威下严格全序。

### 5.5 弱保证作为跨后端契约
`commit()` 的「游标(KV)写 + claim(Message)移」本就非原子，靠**幂等再收集**容错。契约测试须钉**最弱共同保证**：「partial-commit 后 re-collect 不丢不重」。**禁止** Redis 用 MULTI 跨端口「改得更原子」而与 FS 发散。claim 后 `cur` 须仍可列（§4.1 box 契约），单列入测试。

## 6. 跨机 liveness 模型（D7）

**真相源 = beat 新鲜度（经时间权威，§6a）**，不再以 `process.kill` 为准。

### 6.0 枚举反转（CRITICAL，原 spec 漏判）
现链 `lastBeatMs → onlineAliases → activeSessions → process.kill`（`heartbeat.mjs:17`→`sessions.mjs:48,31`）**先经 PID 门枚举**，远端会话在 beat 被读前已被滤除 → Redis 后端把每个远端 peer 报 DEAD → **远端锁立即可偷（双写者）**。
**反转**：`onlineAliases`/`lastBeatMs` 改**直接 `LivenessStore.listFresh()`**（扫 `self` ns）+ beat 门；本机 PID 仅作**找到候选之后**的同机 DEAD 快路径，**绝不**作枚举过滤。须审计全部消费者：
- `reclaimable`/`lockList`/`lockHolder`/`lockFree`（`locks.mjs:30,95,104,109`）。
- `gcBroadcast` 水位线（`gc.mjs:14`，见 §9 CRITICAL）。
- `gcDeadSessions` 的 `activeSids` 保活守卫（`gc.mjs:57`）——跨机不能再用 `activeSessions()`(PID) 当「别删活会话」的护栏，须改 beat 门宽窗。

### 6.1 三态（去 PID 后）
- `freshness < heartbeatTtl` → ENGAGED；`< sessionDeadTtl` → AMBIGUOUS；否则 DEAD。
- 新增配置 `SESSION_DEAD_TTL`（DEAD 判定宽窗，应 ≫ `heartbeatTtl` 且 ≫ 最大可容忍 skew）。
- **本机 PID 快路径**：同机且候选 PID 已亡 → 立即 DEAD（保留即时本地崩溃检测）；跨机/无本机记录 → 退到 beat 新鲜度。
- **语义损失**（如实记录）：跨机看不到远端 PID，崩溃会话在 beat 转陈旧前看着仍活；失去「进程活但 idle/卡死」（AMBIGUOUS 原由 PID 提供）精确区分；`registryLooksStale`（`sessions.mjs:41`）的「平台改格式时别误杀」安全阀在 beat 模型下无对应物——须以 beat 门的宽窗 + 保守不删覆盖。

### 6a 时间权威（CRITICAL，防时钟偏移）
`beat_ts` 由各机墙钟写，`now - beat_ts` 跨机减两机墙钟 → skew 下**早偷活锁 / 僵尸不回收**。**禁止跨机减墙钟**：
- **Redis**：beat 与「now」取**同一权威** —— `LivenessStore` 用**服务端 `redis.call('TIME')`**（Lua）盖 beat 时戳并算 `freshness`（返回 `ageMs`），由 Redis 单时钟裁决，彻底消去两机墙钟相减。
- **不用 `PEXPIRE` 存在式租约**：它只给「在/不在」二态，喂不出 `freshness` 的 `ageMs` → 撑不起三态 ENGAGED/AMBIGUOUS/DEAD（`reclaimable` 也需分级 TTL）。故 liveness 必须用「服务端 TIME 算 ageMs」，不可退化为存在式。
- **FS**：单机单时钟，无需改；**共享 FS 跨机 liveness 显式不支持**。
- **skew 预算**：要求 `heartbeatTtl`/`SESSION_DEAD_TTL ≫ max skew`；连接探测测 client↔server skew，超预算 `diag` 告警。
- **两个独立单权威**：`seq`（§5.4，定序）与服务端 `TIME`（liveness 时长）是**两套互不相干的单权威**——seq 排消息、TIME 计 beat，皆不跨机减墙钟。这是 D6/D7 的隐藏需求；§8 须列「liveness-Lua（服务端时间）」。

### 6b 保活归属（三套 idle 机制，§4.4）
| 机制 | 保活 | 实现 |
|---|---|---|
| channels（MCP 同驻 push） | 无需 | 存活=MCP 连接存活 |
| rewake（asyncRewake exit-2） | 无需 | harness 驱动，不 beat |
| watcher（后台阻塞） | **需** | `onTick` beat；ambient 须补 beat |
- watcher 恒与会话**同机** → orphan-guard 用**本机 PID** 合法（这一处 PID 用法跨机仍有效）→ 父死则 orphan-guard 杀 watcher → beat 停 → 会话转 DEAD。「会 beat 的孤儿撑活死会话」被截断（解 Finding 3）。

### 6c 可寻址 ≠ ENGAGED（CRITICAL，独立 trace 挖出）
独立 trace 证实：今天**无任何唤醒/投递机制看 beat 新鲜度**，它们靠进程存活；而 channels（MCP 同驻 push）/ rewake（asyncRewake）两条路**自身不 beat**。一旦 beat 化，若把「在线」一律绑死 ENGAGED 窄窗，则**只用 channels 或只用 rewake 的空闲会话**会被 `sendMessage` 在线门（`send-core.mjs:30`）判离线 → **P2P 消息上游拒写**、orphan-guard 自杀——明明可被唤醒却不可寻址。
**规则**：把「**可寻址/可唤醒**」与「**ENGAGED/beat 新鲜**」解耦。`send` 在线门、orphan-guard、投递判 **`aliveState != DEAD`（宽窗 `sessionDeadTtl`，AMBIGUOUS 仍可寻址）**，**非** ENGAGED。与 §9 GC 宽窗、§6.0 枚举反转**同一条原则**：DEAD 才视为不可达。仅「需立即活动证明」处（如锁 ENGAGED 显示）用窄窗。

## 7. 寻址与跨机仓库身份

新增 `common/lib/storage/keys.mjs`：逻辑键 `{ns, id}`，复用 `paths.mjs` 校验。

| ns | id | FS 落点 |
|---|---|---|
| `broadcast` | — | `broadcast/` |
| `inbox` | `<alias>`（含 new/cur） | `inbox/<alias>/{new,cur}` |
| `lock` | `<lockId>` | `locks/<id>.json` |
| `alias` | `<alias>` | （新）`alias/<alias>.json` 认领 |
| `self`/`cursor`/`chan`/`cont` | `<sid>` | `.self`/`.cursors/*` |
| `status` | `<alias>` | `status/<alias>.json` |

- **FS 适配器**根 = `neighborsDir()`（吸收 repo/worktree 作用域）。
- **Redis 适配器**前缀 `neighbors:{<repoKey>}:`。
- **跨机 `repoKey` 须跨机稳定**：本地路径各异，取根提交哈希（`git rev-list --max-parents=0 HEAD`）/ remote URL / 显式 `CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE`（显式优先）。

### 7a 别名跨机唯一（CRITICAL，原 spec 漏判）
`generateAlias`（`identity.mjs:6`）只对**本机** `onlineAliases()` 去重；去 PID 门后两机独立生成必撞 → 同一 `inbox/<alias>` 被两会话 claim、`lastBeatMs(alias)` 掩盖对方死活。**修**：别名分配改**原子认领** —— `LockStore.tryCreate({ns:'alias', id:name}, {sid})`，撞则换名重试。**认领键的回收必须挂到 `gcDeadSessions`**（`gc.mjs:54`）：清死会话状态时一并删其 alias 认领键，否则崩溃后别名**永久泄漏不可复用**。`sid` 为平台 UUID（`paths.mjs:14` 仅校验形状），**全局唯一作为不变量声明并断言**。

## 8. 适配器实现

**FS（阶段 1）**：现 `store.mjs` 拆进 `storage/fs/{message,lock,kv,watch,liveness}.mjs`，`node:fs` 同步 API 包在 `async` 里（FS 永不阻塞网络，async 仅统一签名）。零依赖、可裸跑。

**Redis（阶段 2，动态 import）**：
- Message：ZSET（§5.4，member=完整 ULID）+ id-keyed `HASH` payload；`claim` = Lua `ZREM+ZADD+HSET claimed_ts`。
- Lock：`SET NX`/`GET`/`SCAN`/Lua compare-and-delete（按 lease，§5.2）。
- KV：`SET`/`GET`/`HSET`(patch)/`HINCRBY`(incr)/CAS-Lua/`DEL`/`SCAN`或维护集合(list)。
- **Liveness-Lua**（服务端 `TIME`/`PEXPIRE`，§6a）。
- Watch：keyspace 通知 + SUBSCRIBE 后复查 + 轮询兜底（§4.4）。
- **往返预算**：`lockAcquire` 的 `listLocks × freshness × 16 重试` 在 Redis pipeline 批量；加往返预算契约测试（每 acquire O(1) 摊还后端读）。

## 9. GC（两后端同构，显式 ts + 宽窗）

撤销 `statSync().mtimeMs` 依赖；并修正 beat 化对 GC 的连带影响：
- **`gcBroadcast`（CRITICAL）**：水位线须用 **`aliveState != DEAD`（宽窗 `sessionDeadTtl`）** 的会话集，**非** ENGAGED 窄窗——否则「beat 陈旧但活着」的远端会话（长工具调用/skew）被漏掉，其未读广播被删 → **永久丢未读**（违反 `gc.mjs:11,13` 不变量）。接受：真崩溃的远端会到 `sessionDeadTtl` 才不再钉住广播。**水位与广播文件命名须在 `seq` 空间**（§5.4），否则 `gc.mjs:28` 的文件名比较跨令牌空间会静默删错。
- `gcDeadSessions`：保留期判定用 `.self` 内容 `beat_ts`（§6a 权威时长）；`activeSids` 护栏改 beat 门宽窗（非 PID），避免误删 beat-陈旧-但活的远端会话整份状态；**并须清死会话的 alias 认领键**（§7a，防别名永久泄漏）。
- `gcInboxCur`：用 `claim` 盖的 `claimed_ts`（保留「按移入 cur 时间保留」语义）。**迁移**：`claimed_ts` 是新字段，已在 `cur` 的旧消息缺失 → 迁移期对缺失者回退 mtime。
- 领域 GC 走端口 `list`+ts+`delete`，FS/Redis 行为一致、可契约测试；Redis 可额外叠 `EXPIRE` 作纵深防御，**真相源是显式 ts/宽窗**。

## 10. 后端选择（按端口混搭，D8）/ 配置 / 钩子降级

- `common/lib/storage/index.mjs` 导出 `getMessageStore()/getLockStore()/getKvStore()/getWatchPort()/getLivenessStore()`（各单例）。
- **按端口选择**：`CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND`（全局默认 `fs`）+ 可选每端口覆盖 `..._BACKEND_MESSAGES|LOCKS|KV|WATCH|LIVENESS`。混搭安全的前提是端口间**无跨端口原子性要求**（§5.5），但**两条硬约束**（违反即双写者/脑裂）：
  - **跨机后端必须 liveness 同源**：`reclaimable` 用 LivenessStore 判**远端**锁/会话死活；若 LockStore/MessageStore 是跨机后端而 LivenessStore 走 FS，则 FS 无远端记录 → `freshness` 返 null → 远端锁立即可偷（§6.0 双写者经混搭复活）。故 **LockStore/MessageStore 若跨机，LivenessStore 必须同为该跨机后端**。
  - **MessageStore 同 repoKey 跨机一致**：同一 `repoKey` 下所有机器的 MessageStore 后端必须相同；否则两机消息互不可见（脑裂）。混搭指**端口间**混搭，非「同 repoKey 按机器分裂 MessageStore」。
  - 安全的典型混搭：全 Redis（跨机）；或全 FS（单机）；单机内可把热 KV/liveness 与消息分置以调延迟，但跨机时三者（消息/锁/liveness）须同后端。
- 其它配置：`..._REDIS_URL`、`..._NEIGHBORS_NAMESPACE`、`..._SESSION_DEAD_TTL`。
- **Redis 客户端生命周期（钩子）**：一次性进程必须 `finally` 显式 `await client.quit()`；**connect 死线**（≤500ms）+ 超时 `socket.destroy()`（用户态 `Promise.race` 取消不了内核 SYN 超时，须显式毁套接字）；失败优雅降级（`diag` + 跳过依赖存储的动作，**绝不抛异常卡死会话**）。PostToolUse 每工具调用都触发——Redis 有每调用网络税：**单机**可把热 KV/liveness 留 FS 缓解；**跨机**（liveness 必 Redis，§10 约束）则 `beat` 走 fire-and-forget 有界丢失 + 连接复用不可得时接受该税。

## 11. `watcher pidfile`（机器作用域）
`claimWatchPid`（`watch.mjs:23`，O_EXCL 单例守卫）经 LockStore/KVStore 落，但守护身份须含 **`machineId`**（`{machineId, pid}` 或 Redis `SET NX EX` 租约 keyed by `{repoKey, sid, machineId}`）——裸 PID 跨机无意义（PID 4242 两机皆存在）。watcher 进程恒机器本地（唤醒本地会话），其本机 PID 存活检查合法。

## §11a Windows / NTFS 注意事项（jade-vole 真机实测，exp/win-fs-poc/）

FS 后端默认 POSIX 语义；以下两点使其可移植到 Win32 原生 NTFS（POSIX 零成本、不进加固分支）：
- **rename 非可靠单胜出**：Win32 下多进程并发 `rename(同 from→同 to)` 全返回 OK 但仅 1 个落地 → `claim` 若靠 rename 单胜出会重复投递。故 `claim` 用 **O_EXCL**（`createJsonExclusive` 抢 `cur/<id>`）仲裁单一胜出，rename 不再承担仲裁。`tryCreate`（锁）本就 O_EXCL，可靠。
- **rename 覆盖在读者持有 dest 时 EPERM**：`atomicWriteJson` 的 `rename(tmp→dest)` 在 Win32 有读者读 dest 时抛 EPERM/EACCES/EBUSY（读者侧无撕裂）。故包**短退避重试**（`renameWithRetry`）。
- **勿放 `/mnt/c`（9p）**：9p 上 `replace` 对读者非原子（读者见瞬时 ENOENT）；neighbors 目录须在原生 NTFS 或 ext4，不在 WSL 的 `/mnt/c` 挂载下。
- 可用原语（Win32 实测）：O_EXCL 建（单胜出可靠）、`kill(pid,0)` 验活、unlink 开着的文件（`FILE_SHARE_DELETE` 立即消失）、无读者时 rename 覆盖。

## 12. 阶段划分

**阶段 1 — 接缝 + FS（无 Redis）**
1. 五端口 + `keys.mjs` + 进程内 async 互斥工具。
2. 调用点改异步；消灭 RMW（§5.3）；`lockAcquire`/`commit` 串行化（§5.1）；锁加随机 `lease`（§5.2）；排序令牌迁 `seq` 空间（§5.4，含 `maxInboxId`/`sinceId`/`gcBroadcast` 文件名）。
3. FS 适配器实现五端口；GC 改 ts + 宽窗 + 清 alias 认领键（§9）；liveness 枚举反转 + 时间权威（FS 单时钟）+ 本机 PID 快路径（§6/§6a）；**可寻址≠ENGAGED 解耦**（§6c，`send`/orphan/投递判 `!=DEAD`）；别名原子认领（§7a）；ambient watcher 补 beat（§6b）；WatchPort 承载 `runCondition` 全契约（§4.4）。
4. 更新 `build/build.mjs` 纳入 `storage/`；`bundle-freshness.test.mjs` 守新鲜。
5. **契约测试**每端口一套，FS 全绿：弱保证（§5.5）、跨进程乱序下 `seq` 升序（§5.4）、list 跳坏永不抛、claim 后 cur 可列、acquire 往返预算、steal-ABA（lease）、别名认领竞态、可寻址≠ENGAGED（空闲非 beat 会话仍可被 `send`，§6c）。
> 注：liveness PID→beat、别名认领、GC 宽窗均为**有意的、可测的行为变更**，非「零变更」；其余对外语义不变。

**阶段 2 — Redis（含跨机）**
1. 动态 import 客户端；五端口 Redis 适配器（§8，消息 `seq=INCR` 折进 publish Lua）；按端口工厂接线（D8 + 跨机同源约束 §10）。
2. 跨机 `repoKey` 身份（§7）；keyspace 通知 + 复查 + 轮询兜底（§4.4）；liveness-Lua 服务端 TIME 三态（§6a）；钩子连接生命周期（§10）。
3. **同一套契约测试**跑 Redis 全绿。
4. **双命名空间跨机集成测试**：两 namespaced 客户端模拟两机 + 注入时钟 skew，验证 `seq` 全序/锁不被误偷/liveness/唤醒/GC 不丢未读/别名不撞/空闲会话仍可寻址 跨「机」成立。

## 13. 受影响文件（非穷举）

`common/lib/`：`store.mjs`→拆 `storage/`、`paths.mjs`、`locks.mjs`、`deliver.mjs`、`cursor.mjs`、`chancursor.mjs`、`contchain.mjs`、`heartbeat.mjs`、`sessions.mjs`、`identity.mjs`（别名认领）、`status.mjs`、`gc.mjs`、`watch.mjs`、`send-core.mjs`。
脚本/钩子：`idle-rewake.mjs`、`watcher-run.mjs`、`on-post-tool-use.mjs`、`on-stop.mjs`、`session-start`。
MCP：两个 server + `*.bundle.mjs`、`channel-server.mjs`（pump 走端口）；`build/build.mjs`；`package.json`（optionalDependency）。
测试：新增 `tests/contract/*`、`tests/integration-cross-machine.test.mjs`；既有并发/锁/投递测试随异步签名更新。

## 14. 风险与回退

- 异步化波及面广（函数颜色传染）；缓解：分阶段、契约测试先行、保持对外语义。
- 跨机 liveness 牺牲即时崩溃检测 + 依赖有界 skew；缓解：时间权威（§6a）、宽窗 GC（§9）、本机 PID 快路径、skew 告警。
- 跨机别名/排序依赖原子认领与 NTP；缓解：§7a 认领、§5.4 水位不丢。
- Redis 不可达 / 钩子延迟；缓解：钩子优先 FS（D8）、优雅降级、FS 默认。
- 回退：后端开关默认 `fs`，可按端口即时切回，FS 路径全程零依赖不受影响。
