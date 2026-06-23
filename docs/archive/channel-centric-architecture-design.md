# Channel 中心架构 —— 完整目标设计

> 本文是 channel 中心架构的**完整设计记录**。**现状:已实现且仍为当前设计**——本方向已合入 main,是当前架构的主干(三层消息私信/聊天室/项目室、Redis 单后端、删 idle-rewake/transient-wait/去重/FS、lock 同步等待、reply 消解)。当前实现见 [ARCHITECTURE.md](../ARCHITECTURE.md) §7a/§8/§10;本文保留作设计依据(「为什么」)的记录。它把 channel 定为投递与唤醒主路径,把读状态提交收口到「`notifications/claude/channel` 发送完成即提交」,引入**三层消息模型(私信 / 聊天室 / 项目室)**,统一为 **Redis 单后端**,并据此移除整个 idle-rewake / transient-wait / 去重 / FS 后端子系统。
>
> 决策候选的推演过程见 [wake-direction-keep-channel.md](wake-direction-keep-channel.md)(已被本文取代)与 [wake-direction-keep-asyncrewake.md](wake-direction-keep-asyncrewake.md)(被否决对照)。与当前实现 [ARCHITECTURE.md](../ARCHITECTURE.md) 冲突处,**以 ARCHITECTURE(现状)为准**。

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
- **房间名即不可变唯一 id(rid)——寻址契约(裁决)**:`#<房间名>` 中的房间名**就是** rid,直接寻址、无 name→rid 索引、无改名断链。`manage_room` 建房时房间名即定终身、**不可改名**(只能改 description)、**全局唯一**(重名建房=操作已存在房间,不新建);故无重名消歧问题。`query(channel=room:<rid>)` 同理。`__project__` 是项目室保留 rid,`broadcast` 是其便捷别名。房间名约束:`/^[a-z0-9][a-z0-9_-]*$/`(与别名同形,但寻址靠 `#`/`@` 前缀区分,见上)。
- **内部一律按 sid keyed,alias 仅作展示名 + 寻址句柄(裁决)**:`@<别名>` 由 alias-claim 解析为**当前持有者 sid**,投递到 `msg:inbox:<sid>`;会话读自己 sid 信箱。内部存储(信箱/成员集/member:rooms/双水位/self)全 key by sid——因 alias 会被回收复用、非稳定身份,sid 才是会话稳定 id。display(`list`/`list_room_members`/消息 `from`)时 sid→alias。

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
| **显式** 加入/退出/被拉入/被踢 | `wake:false` | 一条背景室消息「X 加入/退出」,成员活动时见、不唤醒;**离线/死亡不在此列**(成员身份跨离线持久,死亡静默清理不发 leave,见 §5) | 钩子 |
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
| `manage_room(room, description?, closed?)` | 写 | **建房 / 更新信息 / 解散**:不存在→创建(创建者自动加入);已存在→更新 `description` 或置 `closed`(解散,见下) |
| `update_room_members(room, add?, remove?)` | 写 | **改成员集**——收编 join/leave/invite/kick |

- **房间必有描述**:`description` 说明房间用途/话题,由 **`manage_room` 建房时设、可后续 `manage_room` 更新**;`list_rooms` 展示之,使 agent 据描述判断该不该发言/拉人。项目室描述固定(如「项目级,全员自动加入」)。
- **`manage_room`**:`room` 不存在 → 创建并把创建者自动 `add` 进成员;已存在 → 更新其 `description`(房间名=rid **不可变**,无改名)。空房间的回收见 §11(保留期 GC 副产物,非「一空即清」)。
- **`update_room_members` 映射**(房间须已由 `manage_room` 创建):`join`=`add` 自己 / `leave`=`remove` 自己 / `invite`(拉入)=`add` 他人 / `kick`=`remove` 他人。`from` 由 sid 解析(不接受自报,同 send/lock)。
- **成员变更(显式 join/leave/invite/kick)总是产生一条 `wake:false` 背景消息**(发往该房间):每个 add → 「X 加入房间」、每个 remove → 「X 退出房间」;成员活动时看到、**不惊群**。这是同伴本就该知道的房间真实事件、进房间历史,**非噪声**。拉入**不额外 wake**——要唤起注意另发一条 `wake:true`(wake 由发送者按需,正交)。`from` 由活操作者 sid 解析。
- **在线/离线 ≠ 成员身份(正交)**:成员身份**跨离线持久**——一个会话下线只是 liveness 变化(由 `list` 显示),**不是 leave、不产生退出消息**。只有显式 `remove` 才发「X 退出」。这消解了「死亡 leave 的 from 无法解析」悖论:死亡=离线、成员身份保留,death-GC 在保留期后**静默清理**残留成员条目(不发 leave 消息)。
- **权限全开放(裁决·P3)**:协作信任模型(同 lock advisory),任何成员可 join/leave/invite/kick 任何人、`manage_room` 改任何房间描述——无属主门。`from` 由 sid 解析(不接受自报)。注:项目室成员由 SessionStart 自动管,对 `__project__` 的手动 leave/kick 会在该会话下次 SessionStart 被自动 re-join 撤销(短暂、无害)。
- **加入不回放历史(定案)**:`add` 进房间时,新成员的双水位基线 = 房间当前 max `_order`——**加入即「从现在起听」,不自动注入历史**。要补上下文用 `query(channel=room:<rid>)` 显式读**未 GC 的房间历史**(回放与历史可达解耦:订阅是订阅、补课是补课)。
- **发消息/查历史不新增接口**:`send(to="#<房间名>")` 发室消息,`query(channel=room:<rid>)` 查室历史(亦即加入后的补课通道)——复用现有工具。
- **解散 = 封闭(closed),非删除(裁决)**:`manage_room(room, closed:true)` 把房间标 `closed` → **此后拒绝任何新 send**(发到该房间报错),但**历史照常保留**(受 §11 保留期 GC),成员仍可 `query` 补读历史、可 leave。封闭不删 meta/历史;最终随保留期 GC 自然回收。`closed` 可由 `closed:false` 撤销(重开)。
- **项目室**:`rid="__project__"`,SessionStart 自动 `add` 自己(内部调用,不占工具面)→ 发 `wake:false`「X 加入」背景事件(每会话一次,受房间保留期约束);会话死亡=离线(由 liveness/`list` 反映,成员身份保留),**不发 leave**,death-GC 静默清成员条目。
- **成员变更对 pump 可见性**:channel pump 每轮重读 `member:<sid>:rooms` → **下一轮 pump 重读后生效**(非瞬时,经 `withKeyLock(pump:sid)` 串行)。被拉入时若要立刻唤起注意,`invite` 方另发的 `wake:true` 消息**同时写入被邀者私信箱**兜底——不依赖被邀者 pump 是否已把新房间纳入监听。

## 6. 数据模型(Redis 单后端)

键前缀 namespace = **作用域感知**(`intercom:{<namespaceKey>}:`,整个 namespaceKey 进 `{}` 哈希标签同 slot)。`namespaceKey` 派生:**显式 `INTERCOM_NAMESPACE` 覆盖一切** > **`repo` 作用域(默认)= repoKey(根提交哈希,跨 worktree/克隆/机器共享)** > **`worktree` 作用域(opt-in)= `repoKey.<顶层路径哈希12hex>`(同 repo 不同 worktree 隔离,本地)**。见 `conn.mjs:namespaceKeyFor`。

| 数据 | Redis 键 | 说明 |
|---|---|---|
| 私信(maildir 语义) | `<ns>:msg:inbox:<sid>:<box>`(`new`/`cur`,ZSET seq + HASH) | **按 sid keyed**(非 alias);会话读自己 sid 信箱;投递后 claim(new→cur) |
| 房间消息流 | `<ns>:room:<rid>:z`(ZSET score=seq)+ `:h`(HASH id→JSON) | 项目室与命名室同构;`_order`=全局 `msg:seq`(与私信/广播同一单调全序) |
| 房间成员 | `<ns>:room:<rid>:members`(SET of **sid**) | 项目室含全体;display 时 sid→alias |
| 房间注册 | `<ns>:rooms`(SET of rid)+ `room:<rid>:meta`(HASH `{description, created_ts, creator_sid, closed}`) | **rid=房间名**(键即 id,无独立 name 字段);`closed` 标解散(§11);`description` 必有 |
| 会话所在房间 | `<ns>:member:<sid>:rooms`(SET of rid) | **按 sid keyed**;pump 快查 |
| **per-(会话,房间)双水位** | `<ns>:roomcur:chan:<sid>:<rid>` 与 `<ns>:roomcur:hook:<sid>:<rid>`(**两个独立 KV 键**)| 见 §7;拆两键=单写者隔离(channel 只写 chan 键、钩子只写 hook 键),**不可合并为一键两字段** |
| 别名⇄会话 / 存活 | `<ns>:self:<sid>`→alias(display)；alias→sid 认领(addressing,见 alias-claim)；liveness `beat_ts`(服务端 epoch-ms) | **内部一律 keyed by sid**;alias 仅作展示名 + 寻址句柄 |
| 锁 / 订阅 | `<ns>:lock:<id>` / `<ns>:locksub:<id>:<sid>` | 不变 |

**删除**:`.cursors`(单 broadcast 游标)、`.chan.json`(chancursor)、`.waits`、`.watch`、`.channel`(channelLive)及全部 FS 布局。

## 7. 投递与提交:per-room 双水位(根除 stranding / 双显 / 竞争)

每个会话**对每个所在房间**持两个独立高水位(**两个独立 KV 键** `roomcur:chan:<sid>:<rid>` 与 `roomcur:hook:<sid>:<rid>`,非一键两字段):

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

`send(expects_reply)` 仅保留线程化标记。agent 发完即结束回合;回复作为普通消息到达时按其 wake 由 channel/钩子投递。删除 `armReplyWait` / reply `.waits` / `hasReply` / reply 超时。

- **reply 不限私信**:`send(to, reply_to=#X)` 中 `to` 可为私信/房间——reply 走目标轴决定的流。`reply_to=#X` 的 `#X`(shortRef)**在当前 `to` 的流内解析**(私信→自己信箱;房间→该房间流);shortRef 跨流碰撞时**优先当前流**,不做跨流引用。
- **已接受降级(非「无需超时」)**:end-turn 模型下 reply 不死锁(已交还用户),但**放弃了「等不到主动告知超时/对端 DEAD」**——同步请求-应答降为 best-effort,可能石沉大海无声。`broadcast/项目室 + expects_reply` 无收束兜底。这是**有意接受的降级**。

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

chat server 周期(建议 15s)`beat(sid)`。stdio、client-owned、寿命≈会话([_exit-on-disconnect](../../plugins/intercom/mcp/_exit-on-disconnect.mjs))→「server 活」是比 pid 更准的存活信号,取代钩子/idle-rewake 的所有 beat 点。**但 SessionStart 仍打首次 beat 作冷启播种**(chat server 冷启可能 >30s——首次 `npm ci`——期间无 beat 会判离线、`send` 撞在线门),chat server 周期 beat 续命。发现/在线门逻辑不变,真值源仍是 LivenessStore(Redis,服务端时钟)。**已知降级**:chat server 独立 beat 永新鲜 → 卡死会话被判 ENGAGED、死者锁/别名回收变慢(靠 `LOCK_HOLD_TTL` 兜底)。

## 10. Redis 单后端收口

- **删除**:`lib/storage/fs/*`(kv/liveness/lock/message/watch 五适配器)、`storage/index.mjs` 的 `backendFor`/`pick`/per-port 选择、`STORAGE_BACKEND`/`STORAGE_BACKEND_<PORT>` 配置、`assertBackendReady` 的 FS 分支、`migrate-fs-to-redis` 工具。
- **WatchPort 仅留 Redis 实现**(keyspace 通知 + 轮询)——既是 lock-wait 的阻塞底座,也是 channel pump 侦测新消息的 watch(取代原 FS `fs.watch`)。
- `_order` 恒 seq、liveness 恒服务端 TIME、namespace 恒 repoKey——跨机正确性成为唯一路径,无单机/同 FS 约束残留。
- `redis` 从「懒加载二等依赖」升为**一等必需依赖**(顶层 import 即可,无需 `await import` 守卫)。

## 11. GC

- **室消息(修订·CRITICAL+HIGH)**:一条可清 ⟺ **(超绝对保留期下限 ∧ 被所有「活成员」相关水位越过)∨(超硬上限,无条件清)**。① **绝对保留期下限**(像私信 `cur` 7 天):无条件保留 N 天,给晚加入者确定的 query 补课窗口,把「补课历史可达」与「水位 GC」解耦(否则 F4:join 基线=max 被 GC 读作『已越过=可清』→ 旧成员推进/死亡即蒸发历史 → 补课补空)。② **只看活成员**:水位投票只取 `onlineAliases` 活成员(同现 `gcBroadcast` 不变量),死成员不 pin。③ **硬上限封顶(修订·A5 缝)**:仅 ①+② 是 AND,一个长期空闲的**活**成员 hook 水位卡死 → wake:false 消息超期也不清 → **仍无界堆积**。故加独立硬上限(如保留期 ×K 或固定条数 M),超之**无条件清**(牺牲极端落后成员的可达性换封顶,与「加入不回放、补课限未 GC」语义自洽)。④ **GC 顺序**:room-消息 GC 在 `gcDeadSessions` 之后跑、按清理后活成员集重算。
- **私信**:`cur` 按 `claimed_ts` 保留期清,`new` 永不清。
- **房间解散/回收**:`closed` 房间**不立即删**——历史受 §11 室消息保留期保护,成员可继续 query 补读;meta 与历史随保留期/硬上限自然回收。**无「一空即清」**(避免有未过期历史的无成员房间被误删、与 A2 补课窗口冲突)。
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
- `lib/deliver.mjs`:reply 相关(`hasReply`/`maxInboxId`/`hasFromAfter`)删——但 **`repliedRefsBy` 保留**(它服务 `query(unanswered)`、与 reply-watcher 无关,勿连带误删);`collectUnread` 改为「按成员房间集只收 wake:false 室消息(+ wake:false 私信),按 sid 读信箱」。
- `scripts/on-post-tool-use.mjs`/`on-stop.mjs`:删去重分支;只投 wake:false(私信+室)+ 推 `hook` 键。
- `lib/config.mjs`:删 `DELIVERY_MODE`/`IDLE_WAKE_MODE`/`IDLE_WATCH*`/`MAX_TRANSIENT_WATCHERS`/`REQUEST_DEFAULT_TIMEOUT`/`STORAGE_BACKEND*`;留 `LOCK_WAIT_TIMEOUT`、房间保留期/硬上限。
- `lib/storage/index.mjs`:删后端选择,直返 Redis 适配器。
- `lib/cursor.mjs` → per-room 双水位读写(**两键** `roomcur:chan:<sid>:<rid>` / `roomcur:hook:<sid>:<rid>`)。
- `lib/storage/.../message`:`{kind:'broadcast'}` 泛化为 `{kind:'room', rid}`;`broadcast`=`rid:'__project__'`;**信箱 key 由 alias 改 sid**;新增房间成员/注册 SET 原语(SADD/SREM/SMEMBERS)、`closed` 守卫(send 到 closed 房间报错);`CLAIM_LUA` 加 `expectWake` 谓词。
- `lib/watch.mjs`:`runWatcher`/`runCondition`/`claimWatchPid` 删;**`WatchPort.waitForChange`(Redis)保留**。
- `mcp/channel-server.impl.mjs`:pump 按成员房间集扫描,**逐条 await-resolve 后** claim/推 `chan` 键(reject 停在其前、下轮重试,不批量末尾写);watch 改 Redis keyspace(`room:*:z` 单 pattern 过滤);redis 在此(MCP 进程)顶层 import。
- `mcp/intercom-server.impl.mjs`:新增 4 个房间工具(`list_rooms`/`list_room_members`/`manage_room`/`update_room_members`)、`beat` 循环;`lock(wait)` 改同步 + 重试;`send` 支持 `to="#房间名"`(按 `@`/`#`/`broadcast` 前缀消歧)、`query` 支持 `channel=room:<rid>`。**钩子路径 redis 保持懒加载**(`await import` + 哨兵)。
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

- **P1 presence(裁决:保留进出消息)**:审查者「噪声/改由 liveness 派生」**被推翻**——它错把「在线/离线」与「成员身份(加入/退出)」混为一谈。二者正交:在线/离线=liveness(`list` 显示),加入/退出=有意成员事件(wake:false 背景消息、进房间历史,同伴本就该知道)。**离线≠退出**,成员身份跨离线持久 → 死亡不发 leave → F3 的「死亡 leave from 无法解析」悖论**自然消解**(只有显式 remove 发 leave、由活操作者 from 解析;death-GC 静默清成员条目)。见 §3/§5。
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
- **pump N 扇出 / 「即时可见」实为下一轮(F6)**:keyspace 用 `room:*:z` 单 pattern 过滤;invite+wake:true 须有不依赖 pump 先就绪的兜底(同时写被邀者私信箱,已入 §5);限单会话房间数。

### 复核轮(第二轮对抗复审 + 用户追加裁决,已改正文)

第二轮专门复核「修复方案本身」+ 通读全文一致性,确认五个修复 sound、无新洞;但暴露残留并由用户追加两条裁决,均已折进正文:

| # | 类型 | 发现 | 修订 |
|---|---|---|---|
| V1 | BLOCKER | rid vs name 寻址契约未定义(name→rid 索引缺失、manage_room rid 来源、改名断链);F2d 误分类为 MEDIUM | §2.1:**房间名即不可变唯一 rid**——`#名`直接寻址、不可改名、全局唯一,整类问题消失 |
| V2 | 真冲突 | 房间解散(F2c)vs §11 保留期 GC 对「无成员+有未过期历史」给相反决定 | §5/§11:**解散=`closed` 封闭标记(仅禁新 send),历史保留**,随保留期/硬上限回收;无「一空即清」 |
| V3 | MEDIUM 缝 | A5「有界堆积」仍漏:§11 是 AND,卡死的活成员让 wake:false 超期也不清→仍无界 | §11:加**独立硬上限**(保留期×K 或固定条数),超之无条件清,真封顶 |
| V4 | 用户裁决 | 内部存储身份 | §2.1/§6:**内部一律 keyed by sid**(信箱/成员/member:rooms/双水位/self),alias 仅展示名+寻址句柄(alias 会回收复用、非稳定身份) |
| V5 | 字面残留 | §3「加入/退出」未对齐 P1、§7「字段」未对齐 A1、§5「即时可见」、§14 repliedRefsBy、room `_order`、reply×房间碰撞 | 全部就地改正(§3/§7/§5/§8.1/§14/§6) |

> V5 中 reply×房间(F1):`reply_to=#X` 在**当前 `to` 的流内**解析,shortRef 跨流碰撞优先当前流、不跨流引用(§8.1)。room `_order`=全局 `msg:seq`(§6)。

### 实现期发现(阶段推进中暴露,留给相应阶段)

- **【阶段1 已完成·已验收】Redis 单后端收口**:删 FS 适配器/后端选择/migrate;544 测试全绿(独立复跑确认)。提交 `913eea3`(代码)+`e9c5f12`(文档)。hook 脚本成功路径补 `process.exit(0)`(redis 开放 socket 吊住事件循环、短命进程须主动退)。
- **【阶段2a 已完成·已验收】内部存储 sid-keying**:信箱/状态键 alias→sid;`sidForAlias`(读 alias-claim 当前持有者 sid)做寻址边界解析;send 解析收件 alias→sid、各会话读自己 sid 信箱;GC 去别名复用守卫(回收别名的新会话有自己 sid 信箱、绝不继承死者)。549 测试全绿(独立复跑)。提交 `6355362`。遗留(后续阶段删):watcher-run/channel pump 仍 fs.watch alias-keyed 空 FS 目录(FS→Redis 迁移残留,不影响正确性,§14 删 idle-rewake 时一并清)。
- **【已裁决·已实现】SCOPE 作用域隔离(redis = 键前缀)**:redis 无目录,隔离靠键前缀。原缺口:namespace 恒 repoKey、无视 SCOPE。**裁决:默认 SCOPE 改 `worktree`→`repo`**(保留 redis 现有 repo 级共享行为、跨机即用),并让 namespace **作用域感知**——`repo`=repoKey;`worktree`(opt-in)=`repoKey.<顶层路径哈希>`(本地隔离);`INTERCOM_NAMESPACE` 显式覆盖一切。整个 namespaceKey 进 `{}` 哈希标签保多键 Lua 同 slot。已实现于 `config.mjs`(默认 repo)+`conn.mjs`(`namespaceKeyFor`)+`plugin.json`(默认 repo),`tests/namespace-scope.test.mjs` 锁行为;544+3 测试绿。**残留(scope 阶段)**:`find-session` global 跨项目枚举在 opt-in worktree 下仍按 repoKey 定位(默认 repo 下无碍)。
- **【环境观察·待查】** 实现 subagent 报告本环境 intercom chat MCP server 别名始终未就绪(`lock`/`status` 报「别名尚未就绪」、`list` 无同伴)——疑 chat server 冷启异常(运行时,与测试改动无关),与 §9 的 SessionStart 冷启 beat 播种相关,值得在实现 MCP-beat 时一并查。
- **【阶段 A1 已完成·已验收】核心投递/提交模型(wake 正交)**:把 broadcast+inbox 投递/提交改成目标模型——① wake 正交投递(channel 投一切 `wake:true`、钩子投一切 `wake:false`,去重彻底删除);② 广播双水位拆两键 `bccur:chan:<sid>`/`bccur:hook:<sid>`(CRITICAL A1,单写者隔离);③ `CLAIM_LUA` 加 `expectWake` 谓词(HIGH A4,置于 ZREM/HDEL 之前、`(m.wake or false)` 归一、-1≡未认到);④ channel pump 逐条 `await notification()` resolve 后提交(HIGH A3,reject 即停在其前、`stopped` break + 收尾 `!stopped` 短路防越过);⑤ 删 `chancursor.mjs`/`channelmark.mjs`/`DELIVERY_MODE`/去重分支;⑥ `gcBroadcast` 取 `min(chan,hook)` 双水位;⑦ idle-rewake/`hasUnread` 读 `chan` 水位适配(A2 删整体)。527 测试全绿(独立复跑确认)。独立对抗复审确认三条 CRITICAL/HIGH 不变量扎实、无丢消息/双显/竞争/卡死/重投。**范围外 MEDIUM(已记录)**:channel 进程已连接但 CC 无补丁、推送被静默丢弃时,`await notification()` 仍 resolve → channel 推进 `chan` 水位 + `claim(true)` → `hasUnread` 查无 → wake:true 消息既未真显示又不被 idle 兜底=静默丢失。这是 channel-centric 对「无补丁环境」的**已知架构取舍**(MCP 无 channel 能力协商回传,纯客户端无法判推送是否落地;与记忆 `channel-over-http-and-ownership-modes` 结论一致),非 A1 并发回归。**部署建议**:wake:true 流量依赖 CC channel 补丁;无补丁部署应主要靠 `wake:false`(钩子/idle 兜底通路)。
- **【真洞 A 已修·A2a 已验收】channel pump 触发链**:~~A1 后~~ pump 触发原用 `fsWatch` 盯 FS 目录、Redis 下永不 fire→30s。**A2a 已迁到 Redis keyspace 通知**(`subscribeKeyspace`:`duplicate()` 专用 pub/sub + `CONFIG SET notify-keyspace-events KEA` + 订阅广播流键与本会话 sid inbox 键的 `__keyspace@0__:<key>` + 2s 短轮询兜底),wake:true 侦测 30s→即时/最坏 2s。本环境 keyspace 可用(`notify-keyspace-events=AKE`)。531 测试绿,提交 `f47dac3`(独立复跑+抽查确认 fsWatch 退役、订阅键对齐、无连接泄漏)。**A2b 删 idle-rewake 兜底的前置已就绪。**(独立对抗复核三不变量扎实见上条。)
- **【阶段 A2b 已完成·已验收】删 wait/wake 子系统 + lock 同步 + reply 消解 + MCP-beat**:① `git rm` idle-rewake/watcher-run/waits/watch.mjs + 6 测试 + hooks.json asyncRewake 武装 + config 旋钮(IDLE_*/MAX_TRANSIENT_WATCHERS/REQUEST_DEFAULT_TIMEOUT);② **lock(wait) 改同步 MCP handler `waitThenAcquire`**(阻塞 WatchPort,谓词 `lockHeldByMe ∨ lockFree`,`LOCK_WAIT_TIMEOUT` 压 120→30s,超时 ❌ 可重试;handoff 保留 locksub+notify=one 原子交接,被交接者 lockHeldByMe→✅ 不重抢;sid 入口捕获修 null-sid crash;超时分支 re-check lockHeldByMe 修 handoff-at-buzzer 误报);③ reply 消解(expects_reply 仅线程化标记,删 armReplyWait/hasReply/reply 超时,保留 repliedRefsBy 供 query unanswered);④ MCP-beat(chat server 15s 周期 beat 单一存活源,不 unref,SessionStart 首 beat 冷启播种)。**444 测试全绿(独立复跑)**。提交 `3512b71`。**独立对抗复核 lock 同步四不变量(不双授/交接不重抢/超时+ABA/删除无回归)逐一证伪未果、扎实**;两非 blocker 观察:幽灵交接有界滞留至 LOCK_HOLD_TTL(已接受)、同毫秒 FIFO ts 碰撞=公平性瑕疵非正确性。「别名未就绪」判为环境(当前会话跑旧插件代码、CC 不热重载),非代码 bug。**至此路径 A(核心 channel-centric 投递/唤醒/等待模型)全部完成**——idle-rewake/transient-wait/去重/FS/chancursor/channelmark 子系统全部蒸发;剩路径 B(房间模型,叠在已验证的新模型上)。
- **【阶段 B1 已完成·已验收】命名聊天室(叠加,不动 broadcast/SessionStart auto-join——留 B2)**:实现三层消息模型的中间层。① **房间存储**(`message.mjs`):`{kind:'room', rid}` 流(复用 publish/list/maxId/delete、_order=全局 msg:seq)+ 成员/注册/meta SET 原语;② **per-(sid,rid)双水位拆两键** `roomcur:chan`/`roomcur:hook`(`roomcursor.mjs`,复用 A1 bccur 范式);③ **room.mjs 域层**:manageRoom/addMember/removeMember/isRoomClosed/join 基线/presence;④ **4 工具**(`list_rooms`/`list_room_members`/`manage_room`/`update_room_members`);⑤ **`#` 前缀寻址**(send-core:`to="#rid"`、closed 拒发)+ `query(channel=room:<rid>)` 补读;⑥ **pump 扫成员房间集投 wake:true** + keyspace **单 pattern `room:*:z` pSubscribe**(F6,成员变更下轮 pump 重读 memberRooms 生效、无重订阅);⑦ **collectUnread 扫成员房间集投 wake:false** + 各房间 hook 水位;⑧ **gcRooms**(保留期下限 ROOM_RETENTION_FLOOR_S 默认 7d + 硬上限 ROOM_HARD_CAP_S 默认 30d + 只看活成员 min(chan,hook),gcDeadSessions 后跑)+ 死会话清 roomcur/成员条目。**465 测试全绿(21 新房间测,独立复跑)**。**独立对抗复审发现并已修**:C1(CRITICAL)addMember 在 SADD member:rooms→写基线窗口被 pump 撞见 null 水位→回放全史:**拆 roomAddMember(只动 room:members)+ makeMemberRoomVisible,基线先落盘再标可见**;M1(MEDIUM)manageRoom check-then-act 双建竞态→双 presence/clobber meta:**roomRegister 原子 SADD-returns-1 作真建者判据**;L1(LOW)kick/leave 后 roomcur 孤儿键:**removeMember 直接 deleteRoomWatermarks**。**已记录为接受降级(非 B1 回归,与既有 broadcast 同源)**:H2——pump/钩子自跳过用 `m.from===alias`(展示名),别名回收复用后新会话会跳过/越过旧同名别名的室消息→丢失(极窄:别名须被回收且旧消息未消费);与既有 broadcast/inbox 的 `m.from!==alias` 自跳过同模式,sid 化须同改 path A 三流+消息存 sender sid,留待后续统一(broadcast 同病)。**范围外**:`__project__` 项目室与 SessionStart auto-join broadcast 并入留 B2(本阶段保留名已被工具/寻址正则挡)。

- **【阶段 B2 已完成·已验收】broadcast 并入项目室 `__project__`**:把 broadcast 收编进 B1 的房间机制,三层消息(私信/聊天室/项目室)真正统一,删尽独立 broadcast 路径。① **storage 别名**(`message.mjs`):`baseOf({kind:'broadcast'})` 就是 `room:__project__`——无独立 `msg:broadcast` 流,广播=项目室同构;② **SessionStart 自动 join**(`room.joinProjectRoom`+`on-session-start.mjs`):幂等注册 `__project__`(固定描述)+`addMember`——真新增才写 join 基线(不回放,沿用 B1 C1 先落盘再可见)+发 wake:false「X 加入项目室」presence(每会话一次,resume 不重发);取代旧「首启写广播双水位基线」;③ **`to="broadcast"` 路由**(`send-core`):发 `{kind:'room', rid:'__project__'}`,`row.to` 仍存 `'broadcast'`(展示用),限频按发往项目室判定;`query(channel=broadcast)` 经别名查 `__project__` 历史;④ **删独立 broadcast 专路**:`git rm cursor.mjs`(bccur 双水位)、pump/collectUnread 去 broadcast 分支(`__project__` 由 memberRooms 扫到)、keyspace 去 `msg:broadcast:z`(`room:*:z` 单 pattern 覆盖)、channel 启动不再 baseline broadcast(join 已建基线);⑤ **GC 收口**:`git rm gcBroadcast`,广播 GC 进 `gcRooms`(`__project__` 同构);死会话清 `__project__` 成员条目+roomcur;⑥ **项目室守卫**:`manageRoom` 拒 `__project__` closed(项目室不可解散),寻址正则 `/^[a-z0-9]/` 天然挡 `_` 前导。**462 测试全绿(9 新 `project-room.test.mjs`,独立复跑;迁移 broadcast 测试到「先 join 项目室再发」语义,删 `cursor.test.mjs`)**。**独立对抗复审发现并已修**:MEDIUM-1——`broadcastWaitSeconds` 只按 `from` 过滤,B2 后项目室流含本会话自己的 join presence(`from`=自己),令首条真广播被自己的 presence 误判过频(`BROADCAST_MIN_INTERVAL>0` 时每会话首广播被拒):**限频改只数真广播 `m.to==='broadcast'`、跳过 presence**;LOW-2(顺手修)项目室 presence `to==='#__project__'` 显示标签:deliver/query 把它同 `'broadcast'` 显示「广播」。**复审确认六大不变量(不回放/单写者水位/wake 分轨无双显/限频/不可解散/广播 GC 走 gcRooms)未能破坏**;两 LOW 留记:`manageRoom` closed 守卫因寻址正则挡 `__project__` 而生产不可达(纵深防御,无害)、keyspace `__keyspace@0__` 硬编码在非 0 DB 下退化轮询(B2 前既有)。**至此路径 B(房间模型)全部完成**——三层消息统一 over 房间机制,广播=全员自动加入的项目室 `__project__`;H2(self-skip 用展示名别名)留后续 sid 化统一三流(已于下方【H2 根治】阶段根治)。

- **【阶段 H2 根治 已完成·已验收】投递自跳过(self-skip)sid 化**:根治 B1/B2 记录的接受降级 H2。**问题**:pump 与钩子投递时用 `m.from === alias`(展示名)判「自己发的、跳过不投/不越过」,但别名会被回收复用——别名 X 被会话 S1 用过、释放、S2 又认领 X,则 S2 投递时把 S1 当年发的、`from=X` 的室消息/私信误判成「自己发的」而跳过/越过 → 丢失(极窄但确是正确性洞)。**根治**:消息携带发送者 sid,self-skip 按 sid 比较(sid 会话稳定、永不复用)。① **消息携带 `from_sid`**(`send-core.mjs`):构造消息时除 `from`=别名(展示快照)外加 `from_sid`=发送者 sid(`send` handler 注入 `sessionId()`);presence(`room.mjs`)加 `from_sid`=操作者 sid(`addMember`/`removeMember` 新增 `fromSid` 形参,缺省=被增删成员 `sid`——自加入/auto-join 时操作者==成员;invite/kick 时 handler 显式传操作者 sid,使 `from_sid` 与展示 `from` 配对);`publish` 把 `from_sid` 随消息体落 Redis HASH。② **DELIVERY self-skip 改 sid**:channel pump(`channel-server.impl.mjs` 两处:私信 `m.from_sid !== sid`、房间 `m.from_sid === sid`)+ `collectUnread`(`deliver.mjs` 两处:房间 `m.from_sid !== sid`、私信 `m.from_sid === sid`)——私信、室消息(含 `__project__` 项目室)**两类流统一**按 sid 自跳过。③ **保留 `from`(别名)作展示**:消息渲染/`from` 显示仍用别名;`query(sender=别名)`、`repliedRefsBy` 的按发送者过滤**保持按别名**(那是「按别名意图查询」、非会话身份自跳过,**未动**)。④ **无 compat 负担**(决策 0.5):旧消息无 `from_sid`(新代码恒写)→ self-skip 读到 `undefined` 退化为「不跳过」(宁可重投不漏投,与既有容忍一致)。**467 测试全绿(新增别名回收核心用例:S1(sid1,amber)发广播/私信/命名室消息后死、别名 amber 被 S2(sid2)认领,S2 投递**不**跳过 S1 那条`from_sid=sid1≠sid2`、正常收到;迁现有 self-echo/排除自己断言到 from_sid 语义;`sendMessage`/seed 直测补 `from_sid`)**。**对 `repliedRefsBy` sid 化的判断**:**不**沿用——其 `m.from===as` 是「以别名 `as` 为应回复者查其已回复集」的**别名意图查询**(query unanswered 过滤服务),非会话身份自跳过;别名回收后该查询本就该按「当前别名」语义,sid 化无收益且会错配语义,保持按别名正确。

### 审计确认 sound 的部分(未能破坏)

SDK 不杀长 handler **且 stdio 请求并发**(同步 lock-wait 不堵 send/list,比假设更稳);send-resolve 措辞与源码精确一致;keyspace 已正确降级 best-effort+轮询兜底;stdio idle beat 有运行先例;claim/lock 双授不可能(单 Lua 原子);wake publish 后不可变。**凡押「单段 Lua / 单键单写者」处皆扎实;被破开的全是押「两进程各自守纪律」处**——这是本设计的核心教训:正确性须落在后端原子原语,不可寄于跨进程约定。

### 整体完成状态(实现侧)

**channel-centric 重构全部阶段实现完成、测试侧验收**:路径 A(Redis 单后端 → 作用域 namespace → sid-keying → A1 核心投递/提交模型 → A2a pump→keyspace → A2b 删 wait 子系统+lock 同步+reply 消解+MCP-beat)+ 路径 B(B1 命名聊天室 → B2 broadcast 并入项目室)+ H2(self-skip sid 化根治)。每段落绿即提交、精确 pathspec、同伴在途零 sweep;CRITICAL 段(A1 三不变量、A2b lock 同步四不变量)经**独立**对抗复核证伪未果。`bun test` 467 绿。蒸发子系统:FS 后端 / idle-rewake / watcher-run / transient-wait(.waits)/ chancursor / channelmark / 去重层 / 单一 broadcast 游标。

**待真机验证(诚实缺口)**:以上是**测试侧 + 对抗复核**验收,**尚未在全新 CC 会话里跑过**——当前会话加载的是会话启动时的旧插件代码(CC 不热重载)。开一个**新 CC 会话**加载新代码后须验证:① chat MCP server 冷启 + 别名解析(本环境一直报「别名未就绪」,疑冷启异常,须查是否真 bug 还是环境);② wake:true 经 channel 实时投递(依赖 CC channel 补丁);③ 房间 4 工具 + `@#`/`broadcast` 寻址端到端;④ lock 同步 handler 在真 MCP 工具调用下的阻塞/重试(CC 工具调用超时本环境未实测,决策 4 重试兜底);⑤ MCP-beat 存活。这是从「测试绿」到「真能用」的最后一关。
