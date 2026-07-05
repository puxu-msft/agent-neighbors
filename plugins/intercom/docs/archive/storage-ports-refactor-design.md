# 存储层端口重构 —— 目标设计(三轮研讨定稿)

> 本文是 intercom Redis 存储层「按域实体重组」重构的设计,经主会话 × 架构 subagent 三轮对抗研讨定稿。**前提:无向后兼容负担、pre-deployment(无线上持久数据)、可 FLUSHDB。** **现状:已实现且仍为当前设计**——6 端口 + 2 内部基座结构已合入 main、是当前存储层骨架,当前实现见 [ARCHITECTURE.md](../ARCHITECTURE.md) §5。
> **唯一时点差异:本文成文时存储抽象仍以「后端可选」为隐含背景(`index.mjs` 的 `get*Store` 工厂),而其后 FS 后端已整体删除——现 Redis 是唯一后端,工厂直返 Redis 适配器、无后端选择层。** 6 端口/基座/键 taxonomy 本身不受影响。本文保留作设计研讨记录,与 ARCHITECTURE 冲突处以后者为准。演进史见 [CHANGELOG](../../CHANGELOG.md)。

## 0. 动机(现状结构债,均非正确性 bug)

channel-centric 重构后存储层积累的组织/角色债:
1. **MessageStore 超载**:26 方法里只 ~6 个是消息 I/O,其余 13 个是房间目录/成员图——「房间」硬塞进「消息」适配器。
2. **「房间」散落 2 端口 5 键家族**:`room:<rid>:{z,h,meta,members}`+`rooms`+`member:<sid>:rooms`(MessageStore)+`roomcur:{chan,hook}:*`(KvStore)。
3. **`kv:self:<sid>` 双端口共写**:identity(KvStore 写 alias)+ liveness(写 beat_ts)寄生同一记录,所有权混。
4. **命名不成体系** + `keys.mjs` 的 `kvKey` 校验名存实亡(6 个 ns 里 5 个绕过)。
5. **db0 硬编码**(`__keyspace@0__` 三处)、**哈希标签单 slot**(隐式)未文档化。

## 1. 目标:6 端口 + 2 内部基座

**核心决策:按「域实体」分端口(非按 Redis 结构),通用机制下沉为内部基座复用。**

| 端口 | 拥有的键 | GC 边界(机械判据) |
|---|---|---|
| **MessageStore** | inbox 流 `msg:inbox:<sid>:<box>:{z,h}`(经 streambase)+ `claim`(maildir 单胜出,inbox 专属)+ `listInboxSids`/`deleteInbox` | `gcInboxCur`(cur 按 claimed_ts)、`gcDeadSessions` 删整箱 |
| **RoomStore** | room 流 `room:<rid>:{z,h}`(经 streambase)+ 注册 `room:index` + meta `room:<rid>:meta` + 成员 `room:<rid>:members` + 反向索引 `room:member:<sid>` + 双水位 `room:cur:{chan,hook}:<sid>:<rid>`(经 kvbase) | `gcRooms`(保留期+活成员水位+硬上限)、`gcDeadSessions` 删成员+水位 |
| **SessionStore** | per-sid scalar:`session:<sid>`(self+liveness+state+beat_ts 合一)、`session:status:<sid>`、`session:cont:<sid>`(经 kvbase + 专用 TIME Lua) | **`gcDeadSessions`**(driven by liveness ageMs) |
| **AliasStore** | `alias:<alias>`→{sid}(认领,lease 守卫,经 kvbase NX/casDelete) | **`gcAliasClaims`**(独立,lease casDelete) |
| **LockStore** | `lock:<id>`、`locksub:<id>`(不变) | `gcLocks`/`gcLockSubs` |
| **WatchPort** | 无状态(keyspace + 轮询) | — |

| 内部基座(**不出现在 `index.mjs` 的 `get*Store` 工厂**) | 提供 | 复用者 |
|---|---|---|
| **kvbase**（原 `kv.mjs`） | 单 JSON 记录 RMW 原语(`get/put/patch/casNumber/incr/casDelete/createIfAbsent/list`)| SessionStore、AliasStore、RoomStore(roomcur/meta) |
| **streambase**（从 `message.mjs` 抽） | 消息流原语(`publish`=INCR msg:seq+ZADD+HSET / `list` / `maxId` / `deleteMessage`)+ **内部独占全局 `msg:seq`** | MessageStore(inbox 流)、RoomStore(room 流) |

## 2. 关键设计决策(研讨结论)

### 2.1 按域实体分,机制下沉基座(分层)
端口边界 = 域概念边界;实现细节(scalar RMW、流原语)**不泄漏为端口**。`kvbase`/`streambase` 是内部基座(像现 kv.mjs 那样硬化的 Lua),被域 store 复用 → **机制零重复(DRY)+ 语义有边界(封装)**。这是把现状「域逻辑裸调 KvStore/MessageStore」反转为「域 store 封装基座」——同样复用,方向对了。

### 2.2 streambase 抽四原语;claim 不进
`publish`/`list`/`maxId`/`deleteMessage` 是 inbox 流与 room 流**真同构**的四原语 → streambase。**`claim`(new→cur 单胜出搬移)是 inbox maildir 专属、房间用双水位不搬移 → 留 MessageStore,绝不误抽进 streambase。** registry/meta/members/枚举各留其域 store。

### 2.3 全局 `msg:seq` 归 streambase 内部
seq 是**全局单调全序**(私信+房间跨流统一,collectUnread 归并依赖)。它**不归任何域 store**,是 streambase 的内部常量 key——两域 store 经 `streambase.publish` 共用、谁都不"拥有"。避免「seq 归某域 store、另一域反向依赖」的端口间耦合(与 kvbase 不持业务语义对称)。

### 2.4 RoomStore 拥有 room 流 → 消除跨端口共享键
room 流 `room:<rid>:{z,h}` 归 **RoomStore**(经 streambase),非 MessageStore。`send(to="#rid"/"broadcast")` 走 `RoomStore.post`、`send(to="@alias")` 走 `MessageStore.post`,send-core 按前缀路由(路由逻辑不变,只换调用目标)。**广播=`__project__` 房间走 RoomStore.post**——B2「广播=项目室」的架构兑现。`addMemberWithBaseline` 的基线 ZREVRANGE 读 RoomStore 自己的 `room:z`,零跨端口。

### 2.5 SessionStore / AliasStore 边界 = GC 物理分离
机械判据(非手感):**被 `gcDeadSessions` 清的 per-sid scalar = SessionStore**(self/liveness/status/cont,全 keyed by sid、随会话死同清);**`alias` 由独立 `gcAliasClaims`(lease casDelete)清、keyed by alias、是寻址 claim 状态机 → AliasStore 独立**。两个 gc 函数物理分离 = 两端口边界的硬证据。这道判据防 SessionStore 重蹈 MessageStore 超载(只收真同生命周期的,不收"凡 per-sid"的)。

### 2.6 self+liveness 合一、单一所有权(治③)
`session:<sid>` 一条记录含 alias/state/beat_ts,由 **SessionStore 单端口**拥有(读/写/beat/删)。liveness 的服务端 TIME Lua 是这条记录的专用 register/beat,与 status/cont 的通用 kvbase 操作**物理隔离不同键**——TIME Lua 不污染通用基座。从「两端口寄生一记录」变「一端口拥有一记录」。

### 2.7 addMemberWithBaseline 单 Lua 全原子(治 C1 升格)
**CROSSSLOT 纠错(研讨第三轮)**:`redisPrefix()`=`intercom:{<ns>}:`,哈希标签 `{<ns>}` 使**同 namespace 全部键同 slot**(`<sid>:<rid>` 在 `}` 外不影响 slot)。故单 Lua 跨 `room:z`/`room:members`/`room:member:<sid>`/`room:cur:*` 多键**可行**(单实例更无 slot 限制)。`addMemberWithBaseline` = 单 Lua:`ZREVRANGE room:z 0 0 WITHSCORES` 取基线(空房 `#r==0`→0)+ `SADD room:members` 探真新增 + 条件 `SADD room:member` + 写双水位。**C1「基线先于可见」从域层调用顺序纪律升格为单 Lua 原子性质**(契合核心教训「正确性须落后端原子原语」)。

## 3. 其余收口(研讨采纳)
- **db0 从 URL 解析**:`conn.mjs` 导出 `keyspaceDb()`/`keyspacePrefix()` 单一真源,`watch.mjs` + `channel-server.impl.mjs` 三处消费,消除隐式 db0 契约。
- **删 `keys.mjs`**:`kvKey` 全局 NS 白名单已证守不住;校验下沉各 store 适配器键构造(RID_RE/sid 形态)。
- **哈希标签单 slot = 显式架构约束**:写进 ARCHITECTURE——intercom Redis 是「单实例/单 slot」假设,横向扩展靠**多 namespace 分片**(不同 repo 天然不同 slot),非单 namespace 内分片。多键 Lua 原子(核心正确性来源)> 臆测 cluster 扩展。
- **`msg:seq` 全局保留**:跨流全序是真实正确性需求(collectUnread 混合排序),非臆测热点;单实例 INCR O(1)、intercom 个位数并发无虞。**不**per-channel 化(会损全序)。
- **flush-safe 假设显式文档化**:本重构靠「pre-deployment 无持久数据、FLUSHDB namespace」;ARCHITECTURE 须显式写明,防未来线上重构盲目 flush。

## 4. 键 taxonomy:before → after

```
kv:self:<sid>               → session:<sid>              [Session,合并 beat_ts]
kv:status:<sid>             → session:status:<sid>       [Session]
kv:cont:<sid>               → session:cont:<sid>         [Session]
kv:alias:<alias>            → alias:<alias>              [Alias]
kv:roomcur:chan:<sid>:<rid> → room:cur:chan:<sid>:<rid>  [Room]
kv:roomcur:hook:<sid>:<rid> → room:cur:hook:<sid>:<rid>  [Room]
msg:inbox:<sid>:<box>:z/:h  → (不变)                     [Message,经 streambase]
msg:seq                     → (不变)                     [streambase 内部]
room:<rid>:z/:h             → (不变,迁端口归属)          [Message→Room,经 streambase]
room:<rid>:meta/:members    → (不变,迁端口)              [Message→Room]
rooms                       → room:index                 [Message→Room,收家族]
member:<sid>:rooms          → room:member:<sid>          [Message→Room,反向索引归 Room 保双写同 Lua]
lock:<id> / locksub:<id>    → (不变)                     [Lock]
```

## 5. 实现分阶段(每段落绿即提交、精确 pathspec、独立验收)

- **R1 — 抽 kvbase + streambase**(行为保持):`kv.mjs`→`kvbase.mjs`(仍可经 index 暂留 getKvStore 过渡)、从 `message.mjs` 抽 `streambase.mjs`(publish/list/maxId/deleteMessage + msg:seq),`message.mjs` 内部改用 streambase。零行为变化、测试全绿。
- **R2 — RoomStore**:房间方法从 MessageStore 迁出到新 `RoomStore`(streambase 流 + kvbase roomcur/meta + 成员 SET);`addMemberWithBaseline` 单 Lua;room 流归 RoomStore;`index.mjs` 加 `getRoomStore()`;全量改调用点(`room/send-core/deliver/gc/handlers` 的 `getMessageStore().roomXxx`→`getRoomStore().xxx`);键改 `room:index`/`room:member`/`room:cur:*`。MessageStore 瘦身为 inbox。
- **R3 — SessionStore + AliasStore + 降级 KvStore**:建 SessionStore(self+liveness+status+cont,合一 `session:<sid>`)、AliasStore(alias 认领);`index.mjs` 移除公开 `getKvStore`(降 kvbase 内部);改 `identity/status/contchain/heartbeat/alias-claim` 调用点;键改 `session:*`/`alias:*`。
- **R4 — 收口**:删 `keys.mjs`、db0 从 URL、ARCHITECTURE 文档化(单 slot 约束 + flush-safe 假设)、FLUSHDB 开发库。

CRITICAL 段(R2 的 addMemberWithBaseline 单 Lua、R3 的 self+liveness 合一 TIME Lua)完成后**独立对抗复核**。

## 6. 风险
- **迁移 moot**:pre-deployment 无持久数据,直接改键名 + FLUSHDB,无迁移脚本、无 RENAME、无 compat 层。**但** ARCHITECTURE 必须显式记「flush-safe 假设」防未来线上误 flush。
- **调用点面广**:R2/R3 的端口归属迁移是机械但量大的改(房间方法当前挂 MessageStore、会话状态裸调 KvStore),靠 grep 全量 + 测试网兜底。
- **非正确性重构**:全程行为保持(除键名),测试是主网;CRITICAL 原子原语单独复核。
