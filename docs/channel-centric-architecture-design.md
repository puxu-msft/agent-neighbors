# Channel 中心架构 —— 完整目标设计

> 本文是**已决策方向的完整目标设计**:以 channel 为投递与唤醒主路径,把读状态提交收口到「`notifications/claude/channel` 发送完成即提交」,并据此把整个 idle-rewake / transient-wait / 去重子系统**彻底移除**。它是 [wake-direction-keep-channel.md](wake-direction-keep-channel.md)(方向 B)推到干净尽头的形态,取代该候选作为实现蓝图;[wake-direction-keep-asyncrewake.md](wake-direction-keep-asyncrewake.md)(方向 A)作为被否决的对照保留。
>
> **决策前提(本文不再论证,仅声明)**:
> - 部署**恒打补丁**(channels 必启用),`notifications/claude/channel` 推送必落地——本架构是 **patched-only**(见 §11 风险)。
> - **send-resolve = 投递成功**:channel 的 `.notification()` promise resolve 即视为「已投递、可提交读状态」(其窄缝见 §11)。
> - **无任何向后兼容 / 存量用户负担**:干净切换,无迁移层、无双轨期、旧瞬态状态 SessionStart 自重建(见 §12)。

## 1. 设计原则

1. **一切唤醒皆消息,一切消息皆经 channel 投递。** ambient(私信/惊群广播)、reply、lock 通知统一为「消息经 channel 推入上下文」——消除「内容晚一个钩子边界」的盲动窗口(channel content-at-wake)。
2. **谁投递谁提交,提交即发送完成时。** channel 投私信 + wake:true 广播,发送完成即 claim/推水位;残留钩子投 wake:false 广播并提交其水位。**无第二本游标、无去重层。**
3. **读状态按「投递者」分轨,绝不共享可变水位。** channel 与钩子写**不同的 KV 键**,从根上消除跨进程 RMW 竞争。
4. **等待不阻塞架构。** reply 等待消解为「channel 投递回复」;lock 等待用同步 MCP handler(它本就想阻塞到拿锁)。**删除整个 transient-wait/idle-rewake 子系统。**
5. **存活信号来自『就是会话本身』的进程。** chat MCP server(stdio、寿命≈会话)周期 beat,作单一 liveness 源。

## 2. 组件与职责

| 组件 | 职责 | 变化 |
|---|---|---|
| **SessionStart 钩子** | 认领别名/写 `.self`、广播双水位基线、GC、onboarding 注入 | 保留;游标基线改双水位(§5.2) |
| **chat MCP server** | 工具(send/list/status/query/lock)+ **周期 beat 存活** | 新增 beat;`lock(wait)` 改同步等待(§7) |
| **channel MCP server** | 投递 **私信 + wake:true 广播**,`.notification()` resolve 后**即提交**(私信 claim、广播推 `bcChan` 水位) | 由「纯推送泵、从不 commit」改为「推送即提交」;删 chancursor |
| **残留投递钩子(PostToolUse/Stop)** | 仅投递 **wake:false 广播** 并提交其 `bcHook` 水位 | 由「投递一切 + 去重」瘦身为「只投 wake:false」 |

被**整体删除**的组件见 §10。

## 3. 唤醒模型(三类,全部经消息)

| 唤醒类别 | 机制 | 投递者 |
|---|---|---|
| ambient:私信到达 | channel 推送(content-at-wake) | channel |
| ambient:`wake:true` 惊群广播 | channel 推送 | channel |
| reply 到达 | **就是一条普通私信**,channel 照常推送 | channel(无专门机械) |
| lock 释放/交接 | **同步 MCP handler** 阻塞在 WatchPort,锁可得即返回 | chat server handler |
| `wake:false` 普通广播 | **不唤醒**,会话活动时由残留钩子投递 | 钩子 |

**不再存在**:idle-rewake / asyncRewake / task-notification / agent-mode watcher / `.waits` / settleWaits / 复合谓词。所有「叫醒」要么是 channel 推一条消息,要么是同步 handler 自己在等。

## 4. 投递与提交模型

- **私信**:channel 投递后,`.notification()` resolve → **claim(new→cur)**。钩子**从不碰私信** → 无重叠、无去重、无竞争。
- **wake:true 广播**:channel 投递后,resolve → 推进本会话 `bcChan` 水位(§5.2)。
- **wake:false 广播**:channel **跳过**(推它=唤醒=惊群);残留钩子在会话活动时 `collectUnread` 投递 → 推进本会话 `bcHook` 水位。
- **去重彻底消失**:私信仅 channel 投、wake:true 仅 channel 投、wake:false 仅钩子投——**三者投递者互斥、零重叠**,无任何消息会被两条路投递,故无需 `channelPushed`/`DELIVERY_MODE`/channelmark。

## 5. 数据模型

### 5.1 私信(不变:maildir)

`inbox/<别名>/{new,cur}/` 维持原状。**唯一变化**:claim 的触发点从「钩子 commit」移到「channel send-resolve」。reply 匹配的 `hasReply` 扫描**删除**(reply 经 channel 自然到达,无需扫描判定)。

### 5.2 广播(核心改造:双水位,替代单游标 + chancursor)

把当前「每会话单一 `cursor.broadcast` 高水位 + 独立 chancursor + Base + 去重」整套,替换为**每会话两个独立高水位**(KV ns 各一,键互不相同):

| 水位(KV) | 推进者 | 含义 |
|---|---|---|
| `bcChan`(ns `bcchan`) | channel(send-resolve) | 「channel 已扫到此 `_order`,其中 wake:true 已投递」 |
| `bcHook`(ns `bchook`) | 残留钩子(collectUnread) | 「钩子已扫到此 `_order`,其中 wake:false 已投递」 |

- **投递判定**:channel 投 `_order > bcChan` 中 wake:true 的;钩子投 `_order > bcHook` 中 wake:false 的。
- **各自推进过一切**:两个水位都**单调推进到自己扫过的 max `_order`**(投自己那类、跳过另一类)。channel 推 `bcChan` 越过 wake:false(它本不投)、钩子推 `bcHook` 越过 wake:true(它本不投)。
- **无 stranding**:`bcHook` 独立于 `bcChan`——`_order=8` 的 wake:false 即使 `bcChan` 已到 10,钩子仍按 `bcHook<8` 正常投递它。这正是单游标做不到、当年需 chancursor+Base 绕开的「稀疏跳过」,双水位**结构上根除**。
- **无双显**:wake:true 仅 channel 投、wake:false 仅钩子投,各水位只投自己那类。
- **无竞争**:`bcChan` 与 `bcHook` 是**不同 KV 键**,channel 与钩子各写各的,**零跨进程 RMW**(对比单游标若被两者共写则需协调)。
- **基线**:SessionStart 把两个水位都置为当前广播 max `_order`(防重放积压),与现行基线同义。

### 5.3 锁(基本不变,等待方式改)

`locks/<id>.json` + `locksub/<id>/<sid>.json` 维持(目标/命名空间/租约/交接逻辑全留)。**变化仅在等待**:`lock(wait)` 从「写 `.waits` + idle-rewake 复合谓词」改为「同步 MCP handler 阻塞在 WatchPort」(§7)。`locksub` 仍登记「谁在等」以支持 `notify=one` 交接定向。

## 6. 提交并发分析(为什么这套无冲突)

- **私信**:channel 独占投递+claim,钩子不参与 → 单写者,无竞争。
- **广播**:channel 写 `bcChan`、钩子写 `bcHook`,**不同键** → 无共享可变状态、无 RMW 竞争。
- **锁**:`acquireExclusive`(Redis 单 Lua)/ FS `wx`+捕获-rename 原子语义不变;同步等待者各自阻塞、释放方原子交接,O_EXCL/Lua 仲裁。
- **残余良性属性**:水位单调取 max、claim 内核级 O_EXCL 幂等 → 任何边缘交错最坏=良性重投,绝不丢/坏(同现行容忍度)。

**结论**:本设计**没有引入**「channel 与钩子共写同一状态」的新竞争——双水位分轨 + 私信单写,是比「channel commit 共享游标」更干净的形态。

## 7. 等待模型

### 7.1 reply:消解,无机械

`send(expects_reply)` 仅保留**线程化标记**(回执/`reply_to` 显示)。**不再有任何等待武装**:agent 发完即结束回合、交还用户;回复作为普通私信到达时,channel 自然推送唤醒。删除 `armReplyWait` / reply `.waits` / `hasReply` / reply 超时——end-turn 模型下 agent 没有「挂着」需要超时打断。

### 7.2 lock(wait):同步 MCP handler

`lock(action="acquire", wait=true)` 的 handler **同步阻塞**在 `WatchPort.waitForChange`:

```
await waitForChange({
  targets: [locks 键],
  predicate: () => 可获取(ns, canonical, me),   // 空闲 ∨ 可回收(DEAD/超租约) ∨ 已交接给我
  timeoutMs: LOCK_WAIT_TIMEOUT,
})
→ 命中则尝试 acquire,返回 ✅/❌(超时)
```

- **一举覆盖三种解锁**:显式 release(fs.watch/keyspace 触发)、**持有者死亡**(谓词每 tick 复查 `可回收`,无需额外 reaper)、`notify=one` 交接(`lockHeldByMe` 谓词)。
- **handoff 保留**:`locksub` 登记在等者;release 原子交接给 FIFO 订阅者,其阻塞 handler 的 `lockHeldByMe` 命中即返回 ✅(已持有,不重抢)。
- **无 `.waits`、无 idle-rewake、无 settleWaits**——等待就在 handler 内,WatchPort 是唯一阻塞底座。

**CC 工具调用超时是此处唯一外部约束**(§11):把 `LOCK_WAIT_TIMEOUT` 压到 CC 容忍的工具调用时长内;到点未得 → 返回 ❌「仍被占,可重试」,agent 自行重试或转向。

## 8. 存活(liveness):chat MCP server 单一 beat 源

- chat server 周期(建议 15s)`beat(sid, 'active'|'idle')`。它是 stdio、client-owned、寿命≈会话([_exit-on-disconnect](../plugins/neighbors/mcp/_exit-on-disconnect.mjs) 保证断开即退),「server 活」是比 pid 更准的存活信号。
- **取代**钩子/idle-rewake 的所有 beat 点(idle-rewake 删除后,空闲会话的 beat 由 chat server 兜)。
- `aliveState` 三态可保留作韧性(pid 兜底),但 AMBIGUOUS(pid 活、beat 陈旧)因 MCP-beat 常新而趋于消失,可后续简化。
- 发现/在线门(`onlineAliases`、send 在线门)逻辑不变,真值源仍是 LivenessStore。

## 9. GC 变化

- **广播**:一条广播在「所有活会话的相关水位越过它」后可清——wake:true 看各会话 `bcChan`、wake:false 看各会话 `bcHook`。纯空闲会话不推进 `bcHook` → 其未消费的 wake:false 广播被保留至该会话活动或死亡(同现行语义)。
- **私信**:`cur` 按 `claimed_ts` 保留期清,`new` 永不清(不变)。
- **死会话**:清残留(`.self`/双水位/状态/信箱/locksub),驱动自 liveness ageMs(不变)。
- **锁**:`gcLocks`/`gcLockSubs`/`gcAliasClaims` 不变;持有者死亡的回收由 SessionStart `gcLocks` + lock-wait handler 的 `可回收` 谓词双重覆盖。

## 10. 删除清单(干净切换,无 compat 顾虑)

**整文件删除**:
- `scripts/idle-rewake.mjs`、`scripts/watcher-run.mjs`(idle 唤醒两路全删)
- `lib/waits.mjs`(`.waits`/settleWaits/复合谓词武装)
- `lib/chancursor.mjs`(独立游标 + Base)
- `lib/channelmark.mjs`(channelLive/channelMode 标记)

**逻辑删除/瘦身**:
- `lib/deliver.mjs`:`hasReply`/`maxInboxId`/`hasFromAfter`/reply 相关全删;`collectUnread` 改为只收 wake:false 广播(+ 私信由 channel 接管后不再经此)。
- `scripts/on-post-tool-use.mjs`/`on-stop.mjs`:删去重分支(channelPushed/channelMode),`collectUnread` 仅投 wake:false 广播 + 推 `bcHook`。
- `lib/config.mjs`:删 `DELIVERY_MODE`、`IDLE_WAKE_MODE`、`IDLE_WATCH*`、`MAX_TRANSIENT_WATCHERS`、`REQUEST_DEFAULT_TIMEOUT`(reply 超时消解)。`LOCK_WAIT_TIMEOUT` 保留(同步等待上限)。
- `lib/cursor.mjs`:单 `broadcast` 水位 → 双水位读写(`bcChan`/`bcHook`)。
- `lib/watch.mjs`:`runWatcher`/`runCondition`/`claimWatchPid`/orphan-guard 删(idle-rewake 专用);**`WatchPort.waitForChange` 保留**(lock-wait 同步等待的底座)。
- `mcp/channel-server.impl.mjs`:pump 由「推 + 推 chancursor」改为「推 + send-resolve 后 claim/推 `bcChan`」;删 channelLive 标记写入。
- `hooks/hooks.json`:删两处 `asyncRewake` idle-rewake 武装;PostToolUse/Stop 仅留瘦身后的投递钩子;新增 chat server beat(在 server 内,不在 hooks)。

**保留**:`_exit-on-disconnect.mjs`(chat+channel 共享)、SessionStart、locks/locksub、storage 端口、`WatchPort`。

## 11. 假设与长期风险(诚实点名)

本设计在**代码上**显著更简,但把若干正确性/可用性押在外部假设上,必须明示:

1. **patched-only 是核心脆弱点。** ambient 唤醒**完全**依赖 channel → 依赖补丁。**stock CC(无补丁)上空闲会话永不被唤醒**,插件核心功能失效。而补丁是对 CC 二进制的修改,**每次 CC 升级即失效**、ToS 风险。**「把核心架构建在二进制补丁上」是本设计最大的长期风险**——代码越干净,对补丁的依赖越硬。若要 stock-CC 退路,须保留 idle-rewake 作 ambient 兜底,但那会**重新引入 dedup**(channel 与 idle-rewake 双投私信)——与本设计的「无去重」核心冲突。**二者不可兼得**:要极简就 patched-only,要可移植就回到方向 A/B 的混合。
2. **send-resolve ≠ 渲染。** `.notification()` resolve 只证「字节写入 stdout」,非「CC 渲染进上下文」(§前文)。提交押在「活管道 + 补丁 → CC 必渲染」上,**罕见失败(CC 在写入与渲染间崩溃)会丢一条消息**。接受此窄缝是本设计的前提。
3. **CC 工具调用执行超时未知。** 决定 `lock(wait)` 同步阻塞的最大时长(§7)。上线前必测:一个 MCP 工具故意 `await` 不同时长,测 CC 在几秒砍调用。砍得早 → `LOCK_WAIT_TIMEOUT` 压到其下 + 返回 ❌-可重试(设计仍成立,只是单次等待变短)。
4. **双水位 GC 复杂度略增**:按广播类型查对应水位,比单水位多一层判断(可接受)。

## 12. 切换(无迁移)

无向后兼容负担 → **干净 cutover**:旧瞬态状态(chancursor/.waits/.watch/单 cursor)全是 SessionStart 可重建或可丢弃的,不迁移。持久用户数据(广播历史、信箱、status、锁)不受影响。新双水位在 SessionStart 以当前 max 基线初始化,旧单 `cursor` 键废弃即可。一次性切换、无双轨期。

## 13. 一句话总览

```
SessionStart 钩子        身份 / GC / onboarding / 双水位基线
chat MCP server          工具 + 周期 beat(单一存活源)
channel MCP server       投私信 + wake:true 广播,send-resolve 即提交(claim / bcChan)
残留投递钩子              仅投 wake:false 广播,提交 bcHook
lock(wait)               同步 MCP handler 阻塞 WatchPort
reply                    无机械——channel 投递回复即完成
                         —— 删:idle-rewake / watcher-run / .waits / chancursor /
                            channelmark / DELIVERY_MODE / 去重 / 单 cursor ——
```

**净效果**:删掉整个 idle-rewake / transient-wait / 去重 / 双游标子系统,投递与提交收口为「channel 投私信+wake:true 并 send-resolve 提交、钩子投 wake:false」,广播用双水位分轨根除 stranding 与竞争,锁等待用同步 handler,reply 自然消解。**代价是 patched-only(最大长期风险)+ 接受 send-resolve 的渲染窄缝 + 一个待实测的 CC 工具调用超时。**
