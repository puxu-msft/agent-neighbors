# Channel 中心架构 —— 完整目标设计

> 本文是**已决策方向的完整目标设计**(实现蓝图)。它把 channel 定为投递与唤醒主路径,把读状态提交收口到「`notifications/claude/channel` 发送完成即提交」,引入**三层消息模型(私信 / 聊天室 / 项目室)**,统一为 **Redis 单后端**,并据此移除整个 idle-rewake / transient-wait / 去重 / FS 后端子系统。
>
> 决策候选的推演过程见 [wake-direction-keep-channel.md](wake-direction-keep-channel.md)(已被本文取代)与 [wake-direction-keep-asyncrewake.md](wake-direction-keep-asyncrewake.md)(被否决对照)。与当前实现 [ARCHITECTURE.md](ARCHITECTURE.md) 冲突处,以本文为目标态。

## 0. 已定决策(前提,不再论证)

1. **patched-only 是接受的架构约束,不是风险。** 部署恒打补丁、channels 必启用、`notifications/claude/channel` 推送必落地。ambient 唤醒完全依赖 channel——这是设计基线,不再为「stock CC 不可用」做任何兜底或 hedge。
2. **send-resolve = 投递成功 = 可提交。** channel 的 `.notification()` resolve 即视为已投递、可提交读状态(窄缝见 §13)。
3. **Redis 单后端。** 删除 FS 后端与后端选择层;不引入 sqlite。`_order` 恒为 Redis seq,liveness 恒用服务端时钟,跨机正确性是唯一且默认路径。
4. **MCP 等待失败可重试。** `lock(wait)` 同步 handler 超时/被 CC 砍 → 返回 ❌,模型自行重试。故 CC 工具调用超时**不再是设计威胁**(有界等待 + 重试覆盖)。
5. **无任何向后兼容 / 存量用户负担。** 干净切换,无迁移层、无双轨期。

## 1. 设计原则

1. **三层消息,统一寻址。** 私信(1对1)/ 聊天室(命名子集)/ 项目室(全员、自动加入,即原「广播」)。三层共用同一条投递管道,只是成员集不同。
2. **一切唤醒皆消息,皆经 channel 投递。** 消除「内容晚一个钩子边界」的盲动窗口(content-at-wake)。
3. **谁投递谁提交,提交即发送完成时。** channel 投一切 `wake:true`、钩子投一切 `wake:false`,发送完成即提交。**无第二本游标、无去重层。**
4. **读状态按「投递者 × 房间」分轨,绝不共享可变水位。** channel 与钩子写不同 KV 键,从根上消除跨进程 RMW 竞争。
5. **等待不阻塞架构。** reply 消解为「channel 投递回复」;lock 等待用同步 MCP handler(失败重试)。删除整个 transient-wait/idle-rewake 子系统。
6. **存活来自『就是会话本身』的进程。** chat MCP server(stdio、寿命≈会话)周期 beat,单一 liveness 源。
7. **单后端。** 全部领域逻辑 over Redis,无后端分支。

## 2. 三层消息模型(核心)

消息有**两个正交的轴**:**目标(to)** 决定收件集,**wake(每条消息)** 决定是否唤醒。两轴独立组合。

### 2.1 目标轴(收件集)

**寻址用显式前缀消歧**(裁决·P2):`to="@别名"` 私信 / `to="#房间名"` 聊天室 / `to="broadcast"` 项目室。三者不共用裸正则,无隐式回退、无静默错投。

| 层 | 寻址 | 成员 | 加入方式 |
|---|---|---|---|
| **私信** | `to="@<别名>"` | 收发双方 | —— |
| **聊天室** | `to="#<房间名>"` | 显式成员集 | 自己 `join` 或被他人 `invite`(拉入) |
| **项目室(=广播)** | `to="broadcast"`(= 房间 `__project__`) | **全体,自动加入** | SessionStart 自动 join |

- **广播并入聊天室**:原「广播」就是「全员自动加入的项目室」。`to="broadcast"` 是房间 `__project__` 的便捷别名。
- **私信保持独立**:1对1、独立信箱——不强行并入房间抽象(房间「居于私信与广播之间」,两端各自保留)。
- **房间按 rid 寻址**:`#<名>` 解析到不可变 rid(name 仅展示、可改不断链);`query(channel=room:<rid>)` 同理。

### 2.2 wake 轴(每条消息,与目标正交)

**wake 是每条消息的属性,不是房间/目标的属性。** 任一目标的消息都可独立标 `wake:true/false`:

| wake | 投递 | 由谁 |
|---|---|---|
| `wake:true` | channel 推送给**在线**收件人(content-at-wake、唤醒) | channel |
| `wake:false` | 收件人**活动时**由钩子投递(不唤醒) | 钩子 |

- 组合自由:`私信+wake:false`(FYI 不必现在回)、`项目室+wake:true`(有意惊群全员)、`项目室+wake:false`(普通广播)均成立。
- **房间不存任何 wake 属性**;`send` 省略 wake 时取一个全局默认(建议 `false`=保守不惊群,opt-in `wake:true`)——这是 send 调用的默认,非房间继承。

## 3. 唤醒模型(由 wake 轴决定,与目标无关)

**统一规则:channel 投一切 `wake:true`(含私信/任意房间)、钩子投一切 `wake:false`。** 目标只决定收件集,不影响是否唤醒。

| 来源 | wake | 机制 | 由谁 |
|---|---|---|---|
| 任意目标的消息 | `wake:true` | channel 推送给在线收件人(content-at-wake) | channel |
| 任意目标的消息 | `wake:false` | 收件人活动时投递,**不唤醒** | 钩子 |
| reply 到达 | (随原 send 的 wake) | **就是一条私信**,按其 wake 走上面规则 | channel/钩子 |
| 加入/退出房间(含被拉入) | `wake:false` | 一条背景室消息「X 加入/退出」,成员活动时见、不唤醒 | 钩子 |
| lock 释放/交接 | —— | **同步 MCP handler** 阻塞 WatchPort,锁可得即返回;超时返 ❌ → 模型重试 | chat handler |

**不再存在**:idle-rewake / asyncRewake / task-notification / agent-mode watcher / `.waits` / settleWaits / 复合谓词。

## 4. 组件与职责

| 组件 | 职责 | 变化 |
|---|---|---|
| **SessionStart 钩子** | 认领别名、**自动加入项目室**、各房间双水位基线、GC、onboarding | 新增自动 join 项目室;游标基线改 per-room 双水位 |
| **chat MCP server** | 工具(send / list / status / query / lock / **list_rooms / list_room_members / manage_room / update_room_members**)+ **周期 beat 存活** | 新增 4 个房间工具与 beat;`lock(wait)` 改同步等待 + 失败重试 |
| **channel MCP server** | 投递**一切 `wake:true` 消息**(私信 + 任意房间),**逐条 `await notification()` resolve 后立即提交**(私信 claim、室消息推 `chan` 键),任一条 reject 即停在它之前——**绝不批量推、末尾一次写水位** | 由纯推送泵改为「逐条 await-提交」;按成员房间集扫描;watch 改 Redis keyspace |
| **残留投递钩子(PostToolUse/Stop)** | 投递**一切 `wake:false` 消息**(私信 + 任意房间)并提交(私信 claim、室消息推 `hook` 水位) | 由「投递一切 + 去重」瘦身为「只投 wake:false」 |

## 5. 房间成员管理(最小接口:3 个扁平工具)

**刻意约束 MCP 接口面**:房间功能只新增 **4 个工具**,且发送/查历史复用现有 `send`/`query`、不新增:

| 工具 | 类型 | 作用 |
|---|---|---|
| `list_rooms` | 只读 | 列房间:**名 + 描述** + 成员数 + 我是否在内 |
| `list_room_members` | 只读 | 列某房间成员 |
| `manage_room(room, description?)` | 写 | **建房 或 更新房间信息**:不存在→创建(创建者自动加入)、已存在→更新其描述 |
| `update_room_members(room, add?, remove?)` | 写 | **改成员集**——收编 join/leave/invite/kick |

- **房间必有描述**:`description` 说明房间用途/话题,由 **`manage_room` 建房时设、可后续 `manage_room` 更新**;`list_rooms` 展示之,使 agent 据描述判断该不该发言/拉人。项目室描述固定(如「项目级,全员自动加入」)。
- **`manage_room`**:`room` 不存在 → 创建并把创建者自动 `add` 进成员;已存在 → 更新其 `description`/`name`。空房间由 GC 回收。
- **`update_room_members` 映射**(房间须已由 `manage_room` 创建):`join`=`add` 自己 / `leave`=`remove` 自己 / `invite`(拉入)=`add` 他人 / `kick`=`remove` 他人。`from` 由 sid 解析(不接受自报,同 send/lock)。
- **成员变更(显式 join/leave/invite/kick)总是产生一条 `wake:false` 背景消息**(发往该房间):每个 add → 「X 加入房间」、每个 remove → 「X 退出房间」;成员活动时看到、**不惊群**。这是邻居本就该知道的房间真实事件、进房间历史,**非噪声**。拉入**不额外 wake**——要唤起注意另发一条 `wake:true`(wake 由发送者按需,正交)。`from` 由活操作者 sid 解析。
- **在线/离线 ≠ 成员身份(正交)**:成员身份**跨离线持久**——一个会话下线只是 liveness 变化(由 `list` 显示),**不是 leave、不产生退出消息**。只有显式 `remove` 才发「X 退出」。这消解了「死亡 leave 的 from 无法解析」悖论:死亡=离线、成员身份保留,death-GC 在保留期后**静默清理**残留成员条目(不发 leave 消息)。
- **权限全开放(裁决·P3)**:协作信任模型(同 lock advisory),任何成员可 join/leave/invite/kick 任何人、`manage_room` 改任何房间描述——无属主门。`from` 由 sid 解析(不接受自报)。注:项目室成员由 SessionStart 自动管,对 `__project__` 的手动 leave/kick 会在该会话下次 SessionStart 被自动 re-join 撤销(短暂、无害)。
- **加入不回放历史(定案)**:`add` 进房间时,新成员的双水位基线 = 房间当前 max `_order`——**加入即「从现在起听」,不自动注入历史**。要补上下文用 `query(channel=room:<名>)` 显式读**未 GC 的房间历史**(回放与历史可达解耦:订阅是订阅、补课是补课)。
- **发消息/查历史不新增接口**:`send(to=<房间名>)` 发室消息,`query(channel=room:<名>)` 查室历史(亦即加入后的补课通道)——复用现有工具。
- **项目室**:`rid="__project__"`,SessionStart 自动 `add` 自己(内部调用,不占工具面)→ 发 `wake:false`「X 加入」背景事件(每会话一次,受房间保留期约束);会话死亡=离线(由 liveness/`list` 反映,成员身份保留),**不发 leave**,death-GC 静默清成员条目。
- **成员变更对 pump 即时可见**:channel pump 每轮重读 `member:<alias>:rooms`,被拉入后立即开始监听该房间。

## 6. 数据模型(Redis 单后端)

键前缀 namespace = 跨机稳定 repoKey(`{repoKey}` 哈希标签同 slot)。

| 数据 | Redis 键 | 说明 |
|---|---|---|
| 私信(maildir 语义) | `<ns>:msg:inbox:<别名>:<box>`(`new`/`cur`,ZSET seq + HASH) | channel 投递后 claim(new→cur) |
| 房间消息流 | `<ns>:room:<rid>:z`(ZSET score=seq)+ `:h`(HASH id→JSON) | 项目室与命名室同构 |
| 房间成员 | `<ns>:room:<rid>:members`(SET 别名) | 项目室含全体 |
| 房间注册 | `<ns>:rooms`(SET of rid)+ `room:<rid>:meta`(HASH `{name, description, created_ts, creator}`) | 列举 / GC;`description` 必有,`list_rooms` 展示 |
| 会话所在房间 | `<ns>:member:<别名>:rooms`(SET of rid) | pump 快查 |
| **per-(会话,房间)双水位** | `<ns>:roomcur:chan:<sid>:<rid>` 与 `<ns>:roomcur:hook:<sid>:<rid>`(**两个独立 KV 键**)| 见 §7;拆两键=单写者隔离(channel 只写 chan 键、钩子只写 hook 键),**不可合并为一键两字段** |
| 别名映射 / 存活 | `<ns>:self:<sid>` / liveness `beat_ts`(服务端 epoch-ms) | 不变 |
| 锁 / 订阅 | `<ns>:lock:<id>` / `<ns>:locksub:<id>:<sid>` | 不变 |

**删除**:`.cursors`(单 broadcast 游标)、`.chan.json`(chancursor)、`.waits`、`.watch`、`.channel`(channelLive)及全部 FS 布局。

## 7. 投递与提交:per-room 双水位(根除 stranding / 双显 / 竞争)

每个会话**对每个所在房间**持两个独立高水位(`roomcur:<sid>:<rid>` 的 `chan`/`hook` 字段):

| 水位 | 推进者 | 含义 |
|---|---|---|
| `chan` | channel(send-resolve) | 「channel 已扫到此 `_order`,其中 wake:true 已投递在线成员」 |
| `hook` | 残留钩子(collectUnread) | 「钩子已扫到此 `_order`,其中 wake:false 已投递活动成员」 |

- **投递判定**:channel 投本房间 `_order > chan` 中 wake:true 的;钩子投 `_order > hook` 中 wake:false 的。
- **各自推过一切**:两水位都单调推进到自己扫过的 max `_order`(投自己那类、跳过另一类)。
- **无 stranding**:`hook` 独立于 `chan`——`_order=8` 的 wake:false 即使 `chan` 已到 10,钩子仍按 `hook<8` 正常投递。单游标做不到、当年需 chancursor+Base 绕开的「稀疏跳过」,双水位结构上根除。
- **无双显**:wake:true 仅 channel 投、wake:false 仅钩子投。
- **无竞争(修订·CRITICAL)**:`chan` 与 `hook` 存为**两个独立 KV 键**(`roomcur:chan:<sid>:<rid>` / `roomcur:hook:<sid>:<rid>`),channel 进程只写 chan 键、钩子进程只写 hook 键 → **单写者隔离、零跨进程 RMW**。⚠️**绝不可**合并为一个 key 的两个字段:现 KV 适配器的 `put/patch` 是整 key JSON 的 GET→decode→SET(非字段级 HSET),两进程并发写同一 key 会 last-write-wins 互相覆盖水位 → 双显 + 永不 GC。这是现 cursor/chancursor 分键正确性的同一来源。
- **私信**:仍 maildir(per-message claim)。channel claim 它推的 `wake:true` 私信、钩子 claim 它投的 `wake:false` 私信——**按 wake 互斥认领**,各认各的、无竞争(per-message claim 天然分轨,无需双水位)。
- **去重彻底消失**:channel 独占一切 `wake:true`、钩子独占一切 `wake:false`——**按 wake 轴互斥、零重叠**(私信与室消息皆然)。

## 8. 等待模型

### 8.1 reply:消解,无机械

`send(expects_reply)` 仅保留线程化标记。agent 发完即结束回合;回复作为普通私信到达时 channel 自然推送。删除 `armReplyWait` / reply `.waits` / `hasReply` / reply 超时——end-turn 模型下无「挂起」需超时打断。

### 8.2 lock(wait):同步 MCP handler + 失败重试

handler 同步阻塞在 `WatchPort.waitForChange`(Redis keyspace + 轮询):

```
await waitForChange({
  targets: [lock 键],
  predicate: () => 可获取(ns, canonical, me),   // 空闲 ∨ 可回收(DEAD/超租约) ∨ 已交接给我
  timeoutMs: LOCK_WAIT_TIMEOUT,
})
→ 命中尝试 acquire,返回 ✅/❌
```

- **一举覆盖**:显式 release(keyspace 触发)、持有者死亡(谓词每 tick 复查可回收)、`notify=one` 交接(`lockHeldByMe` 谓词)。
- **失败即重试(决策 4)**:超时或被 CC 砍调用 → 返回 ❌「仍被占/等待中断,可重试」。模型重发 `lock(wait)`。故 `LOCK_WAIT_TIMEOUT` 取值与 CC 工具调用上限**解耦**——压短亦可,重试补足。**CC 超时不再是设计未知。**
- **handoff 保留**:`locksub` 登记在等者,release 原子交接 FIFO 订阅者,其阻塞 handler `lockHeldByMe` 命中返 ✅(已持有、不重抢)。
- **无 `.waits` / idle-rewake / settleWaits**——等待就在 handler 内,WatchPort 是唯一阻塞底座。

## 9. 存活:chat MCP server 单一 beat 源

chat server 周期(建议 15s)`beat(sid)`。stdio、client-owned、寿命≈会话([_exit-on-disconnect](../plugins/neighbors/mcp/_exit-on-disconnect.mjs))→「server 活」是比 pid 更准的存活信号,取代钩子/idle-rewake 的所有 beat 点。发现/在线门逻辑不变,真值源仍是 LivenessStore(Redis,服务端时钟)。

## 10. Redis 单后端收口

- **删除**:`lib/storage/fs/*`(kv/liveness/lock/message/watch 五适配器)、`storage/index.mjs` 的 `backendFor`/`pick`/per-port 选择、`STORAGE_BACKEND`/`STORAGE_BACKEND_<PORT>` 配置、`assertBackendReady` 的 FS 分支、`migrate-fs-to-redis` 工具。
- **WatchPort 仅留 Redis 实现**(keyspace 通知 + 轮询)——既是 lock-wait 的阻塞底座,也是 channel pump 侦测新消息的 watch(取代原 FS `fs.watch`)。
- `_order` 恒 seq、liveness 恒服务端 TIME、namespace 恒 repoKey——跨机正确性成为唯一路径,无单机/同 FS 约束残留。
- `redis` 从「懒加载二等依赖」升为**一等必需依赖**(顶层 import 即可,无需 `await import` 守卫)。

## 11. GC

- **室消息(修订·CRITICAL+HIGH)**:一条可清 ⟺ **既超绝对保留期下限、又被所有「活成员」的相关水位越过**。① **绝对保留期下限**(像私信 `cur` 7 天):无条件保留 N 天,GC 只清「既越过又超期」的——给晚加入者确定的 query 补课窗口,把「补课历史可达」与「水位 GC」解耦(否则 F4:join 基线=max 被 GC 读作『已越过=可清』→ 旧成员推进/死亡即蒸发历史 → 补课补空)。② **只看活成员**:水位投票只取 `onlineAliases` 活成员(同现 `gcBroadcast` 不变量),死/空闲成员不 pin(否则单会话→项目室无界堆积)。③ **GC 顺序**:room-消息 GC 在 `gcDeadSessions` 之后跑、按清理后活成员集重算。
- **私信**:`cur` 按 `claimed_ts` 保留期清,`new` 永不清。
- **房间**:无成员且空的命名室可清;项目室常驻。
- **死会话**:清残留(`self`/各房间水位/状态/信箱/locksub/成员集条目),驱动自 liveness ageMs。
- **锁**:`gcLocks`/`gcLockSubs`/`gcAliasClaims` 不变。

## 12. 并发分析

- **私信**:channel 独占投递+claim → 单写者。
- **室消息**:channel 写 `roomcur:chan:*` 键、钩子写 `roomcur:hook:*` 键(**两个独立 KV 键**,非一键两字段)→ 单写者隔离、无共享可变写。
- **私信(修订·HIGH)**:claim 的 wake 分轨须**后端强制**——`CLAIM_LUA` 携 `expectWake` 谓词(`HGET` 消息体后 `if m.wake ~= expectWake then return -1`),使「channel 只认领 wake:true、钩子只认领 wake:false」成为单 Lua 原子性质,而非两进程 JS 纪律。(互斥来自 CLAIM_LUA 单段原子,**非 O_EXCL**——Redis 后端无 O_EXCL。)
- **锁**:`acquireExclusive` 单 Lua 原子;同步等待者各自阻塞、释放方原子交接。
- **成员集**:join/leave/invite 是 Redis SET 原子操作(SADD/SREM)。
- **残余良性属性**:水位单调取 max、claim 内核级幂等 → 边缘交错最坏=良性重投,绝不丢/坏。

## 13. 假设(已接受,非待解风险)

1. **patched-only**:已接受为架构约束(决策 0.1),不再列为风险。
2. **send-resolve ≠ 渲染**:`.notification()` resolve 只证字节入 stdout,非 CC 渲染。提交押在「活管道 + 补丁 → CC 必渲染」,罕见失败(CC 在写入与渲染间崩溃)丢一条。**已接受**(决策 0.2)。
3. **CC 工具调用超时**:**已被决策 4(失败重试)消解**——不再需要先实测;压短 `LOCK_WAIT_TIMEOUT` + 重试即可。

## 14. 删除清单(干净切换,无迁移)

**整文件删**:`scripts/idle-rewake.mjs`、`scripts/watcher-run.mjs`、`lib/waits.mjs`、`lib/chancursor.mjs`、`lib/channelmark.mjs`、`lib/storage/fs/*`(5 个)、`scripts/migrate-fs-to-redis.mjs`。

**逻辑删/瘦身**:
- `lib/deliver.mjs`:reply 相关(`hasReply`/`maxInboxId`/`hasFromAfter`)删;`collectUnread` 改为「按成员房间集只收 wake:false 室消息」。
- `scripts/on-post-tool-use.mjs`/`on-stop.mjs`:删去重分支;只投 wake:false 室消息 + 推 `hook` 水位。
- `lib/config.mjs`:删 `DELIVERY_MODE`/`IDLE_WAKE_MODE`/`IDLE_WATCH*`/`MAX_TRANSIENT_WATCHERS`/`REQUEST_DEFAULT_TIMEOUT`/`STORAGE_BACKEND*`;留 `LOCK_WAIT_TIMEOUT`、房间相关。
- `lib/storage/index.mjs`:删后端选择,直返 Redis 适配器。
- `lib/cursor.mjs` → per-room 双水位读写(`roomcur:<sid>:<rid>`)。
- `lib/storage/.../message`:`{kind:'broadcast'}` 泛化为 `{kind:'room', rid}`;`broadcast` = `rid:'__project__'`。
- `lib/watch.mjs`:`runWatcher`/`runCondition`/`claimWatchPid` 删;**`WatchPort.waitForChange`(Redis)保留**。
- `mcp/channel-server.impl.mjs`:pump 按成员房间集扫描,推 + send-resolve 后 claim/推 `chan`;watch 改 Redis keyspace。
- `mcp/neighbors-server.impl.mjs`:新增 4 个房间工具(`list_rooms`/`list_room_members`/`manage_room`/`update_room_members`)、`beat` 循环;`lock(wait)` 改同步 + 重试;`send` 支持 `to=房间名`、`query` 支持 `channel=room:<名>`。
- `hooks/hooks.json`:删 asyncRewake 武装;PostToolUse/Stop 仅留瘦身投递钩子。

**保留**:`_exit-on-disconnect.mjs`(共享)、SessionStart、locks/locksub、Redis 端口、`WatchPort`。

## 15. 切换(无迁移)

无 compat 负担 → 干净 cutover。旧瞬态(chancursor/.waits/.watch/单 cursor/FS 布局)全弃;持久数据本就在 Redis(广播 → 迁为项目室流、信箱、status、锁)。新 per-room 双水位 SessionStart 以房间当前 max 基线初始化。一次切换、无双轨。

## 16. 一句话总览

```
三层消息    私信(1-1) / 聊天室(命名子集,join/invite) / 项目室(全员自动加入=广播)
SessionStart  身份 / 自动加入项目室 / 各房间双水位基线 / GC / onboarding
chat server   工具(send/list/status/query/lock + list_rooms/list_room_members/manage_room/update_room_members) + 周期 beat
channel       投一切 wake:true(私信+任意房间),send-resolve 即提交(claim / roomcur.chan)
残留钩子      投一切 wake:false(私信+任意房间),提交(claim / roomcur.hook)
lock(wait)    同步 MCP handler,失败重试
reply         无机械——channel 投递回复即完成
后端          Redis 单一(删 FS / 无 sqlite)
              —— 删:idle-rewake / watcher-run / .waits / chancursor / channelmark /
                 DELIVERY_MODE / 去重 / 单 cursor / FS 适配器 / 后端选择 ——
```

**净效果**:三层消息(私信/聊天室/项目室)统一 over Redis 单后端;wake 是每条消息的属性、与目标正交;投递+提交收口为「channel 投一切 wake:true 并 send-resolve 提交、钩子投一切 wake:false」,per-room 双水位根除 stranding/双显/竞争;lock 同步等待+重试,reply 自然消解;整个 idle-rewake/transient-wait/去重/FS 子系统蒸发。patched-only 与 send-resolve 窄缝为已接受前提。

## 17. 对抗审计:发现与修订(四路独立复审,实现前置)

设计冻结前经四路独立对抗 subagent 复审(并发/正确性、完整性/回归、平台可行性、房间模型/接口)。下表汇总,**CRITICAL/HIGH 必须在实现前解决**。已折进正文的标「已修订」,需用户裁决的标「⊳待定」。

### 已修订(答案明确,已改正文)

| # | 严重度 | 发现 | 修订 |
|---|---|---|---|
| A1 | CRITICAL | 双水位「HSET 字段级原子」是事实错误:`roomcur` 走 `kv.put/patch`=整 key JSON GET→SET,两进程并发写同键不同字段 last-write-wins 互覆 → 双显+永不 GC | §6/§7/§12:拆成 `roomcur:chan:*` / `roomcur:hook:*` **两个独立 KV 键**,单写者隔离 |
| A2 | CRITICAL | F4:join 基线=max 与 GC「所有成员越过」相互抵消 → 新成员一加入即把历史标记可清 → query 补课补空 | §11:GC 改「既超**绝对保留期下限**、又被**所有活成员**水位越过」才清;基线只用于投递不参与 GC 投票 |
| A3 | HIGH | 批量 pump:推送 reject 但水位前进 / 崩在批末→整批双显 | §4:**逐条 await-resolve 后提交**,任一 reject 停在其前;不批量末尾写水位 |
| A4 | HIGH | 私信 wake 分轨无后端强制(靠两进程 JS 纪律);文档「O_EXCL」描述 Redis 是错的 | §7:`CLAIM_LUA` 携 `expectWake` 谓词,分轨成单 Lua 原子性质;措辞改 CLAIM_LUA |
| A5 | HIGH | wake:false 室消息被单个空闲成员卡住永不 GC → 项目室无界堆积 | §11:绝对保留期下限 + room-GC 只看活成员 |

### 已裁决(用户决定,已改正文)

- **P1 presence(裁决:保留进出消息)**:审查者「噪声/改由 liveness 派生」**被推翻**——它错把「在线/离线」与「成员身份(加入/退出)」混为一谈。二者正交:在线/离线=liveness(`list` 显示),加入/退出=有意成员事件(wake:false 背景消息、进房间历史,邻居本就该知道)。**离线≠退出**,成员身份跨离线持久 → 死亡不发 leave → F3 的「死亡 leave from 无法解析」悖论**自然消解**(只有显式 remove 发 leave、由活操作者 from 解析;death-GC 静默清成员条目)。见 §3/§5。
- **P2 `to` 消歧(裁决:显式前缀)**:`@别名` / `#房间` / `broadcast`,无隐式回退、无静默错投;房间按 rid 寻址、name 仅展示。见 §2.1。
- **P3 房间权限(裁决:全开放)**:协作信任模型(同 lock advisory),任何人可管任何房间/成员,无属主门;`from` 仍由 sid 解析。`__project__` 手动 leave/kick 由下次 SessionStart auto-rejoin 撤销。见 §5。

### 已记录为接受降级 / 实现注意(MEDIUM)

- **reply 超时/对端 DEAD 主动告知丢失(2b/4b)**:end-turn 模型下不死锁,但同步请求-应答从「保证有结局」降为「best-effort,可能石沉大海」。**显式声明为已接受降级**(§8.1 不是「无需超时」而是「放弃超时告知」)。
- **`repliedRefsBy` 须保留**(4c):它服务 `query(unanswered)`、与 reply-watcher 无关;§14 删 `hasReply`/`maxInboxId`/`hasFromAfter` 时**勿连带删 `repliedRefsBy`**。
- **AMBIGUOUS 三态存活漂移(1a/5b)**:chat server 独立 beat 永新鲜 → 卡死会话判 ENGAGED、死者锁/别名回收变慢(靠 `LOCK_HOLD_TTL` 兜底)。
- **SessionStart 仍打首次 beat**(5a):作冷启播种,chat server 周期 beat 作续命——否则 server 冷启(首次 `npm ci` 可能 >30s)期间会话判离线、`send` 撞在线门。
- **lock(wait) 措辞**(并发4):notify=all 本质是惊群(只是 `acquireExclusive` 原子兜成无双授),非「无惊群」;`LOCK_WAIT_TIMEOUT` 压到 25~50s 抢在任何 CC 侧超时前主动返回。
- **redis 在钩子路径保持懒加载**(平台5):只在 MCP server 路径顶层 import;钩子仍 `await import` + 哨兵,守「钩子零依赖」契约。
- **room `list` 增量下推**(平台3):`ZRANGEBYSCORE (chan +inf` 拉增量,勿每轮 O(N·K) 全量重扫;房间层 SADD/SREM/SMEMBERS/room-kind 是净新增适配器原语。
- **reply×房间线程语义(F1)**:`send(to=房间, reply_to=#X)` 合法;`reply_to` 解析域=「同房间流 + 自己私信箱」;删「reply 就是私信」的以偏概全表述。
- **房间寻址按 rid(F2d)**:`send`/`query` 一律按 rid,name 仅展示、`manage_room` 可改 name 不断链;文档统一 rid。
- **房间解散(F2c)**:加显式 dissolve 或「无成员即可清(历史随房间走)+ 保留期」,避免「无成员但有历史」永驻 Redis。
- **pump N 扇出 / 「即时可见」实为下一轮(F6)**:keyspace 用 `room:*:z` 单 pattern 过滤;invite+wake:true 须有不依赖 pump 先就绪的兜底(如同时写被邀者私信箱);限单会话房间数。

### 审计确认 sound 的部分(未能破坏)

SDK 不杀长 handler **且 stdio 请求并发**(同步 lock-wait 不堵 send/list,比假设更稳);send-resolve 措辞与源码精确一致;keyspace 已正确降级 best-effort+轮询兜底;stdio idle beat 有运行先例;claim/lock 双授不可能(单 Lua 原子);wake publish 后不可变。**凡押「单段 Lua / 单键单写者」处皆扎实;被破开的全是押「两进程各自守纪律」处**——这是本设计的核心教训:正确性须落在后端原子原语,不可寄于跨进程约定。
