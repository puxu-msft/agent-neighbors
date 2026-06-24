# channel 存活 / 背压 / ping 探针调查

调查「online(heartbeat)是否如实反映 channel 能否实时推送」——起因:一条 `wake:true` 私信发给一个**显示在线**的同伴(teal-ibis),4 分钟后仍滞留其 `inbox:new`、未被认领、人也没醒。

## 背景机制(先厘清)

- **online** = `session:self:<sid>:beat` 子键新鲜(beat loop 每 ~15s 写 Redis)。它只证明:**进程活着 + beat 定时器在跑 + Redis 通**。
- **channel 投递** = 推送泵 `pump` → `pushOne` → SDK `transport.send()` → **写 server 的 stdout**(CC 从其 stdin 读)。
- 二者**同进程、但两次独立 fire-and-forget**(`runStdio`:`startBeatLoop()` 与 `armChannelPump()` 各一行)。beat 写 Redis、pump 写 stdout——**不同命**。

## 三个受控 POC(本目录)

| 文件 | 验什么 | 结论 |
|---|---|---|
| `poc-backpressure.mjs` | CC 不读 stdout 时,SDK `send()` 会不会挂?背压怎么检测? | **会挂**(缓冲满后 `send()` 等 `'drain'`、CC 不读就永不 resolve → 泵卡在 `pump:sid` 锁里 → 整泵死锁)。检测:**`process.stdout.writableNeedDrain`** / `writableLength` / `write()` 返回值。drain 后挂起的 `send()` 立即解开(是挂起、非崩溃)。 |
| `poc-ping-probe.mjs` | `server.ping()` 能给我们什么? | 二值可达 + **RTT**(如实反映对端应答耗时) + **两种可区分失效**:`-32001 超时`=连着但不应答 / `Not connected`(0ms 立即)=断连。应答负载恒 `{}`(无 CC 状态)。并发安全、超时后迟到应答被丢弃不崩。通知(单向)**探测不出状态**。 |
| `poc-ping-backpressure-coupling.mjs` | **ping 是否等价于 channel 通不通?** | **是,实测成立。** CC 停读 + 灌 channel 通知 → `writableNeedDrain=true` → **同一时刻 `server.ping()` 也 `-32001` 超时**(ping 请求与 channel 推送走同一条 server-stdout→CC-stdin 管道、同时堵死);CC 恢复读 → 两者同时复通。 |

跑法:`node exp/channel-liveness/poc-*.mjs`(自解析 plugins/intercom 的 SDK,无需装依赖)。

## 关键结论

1. **「online」是进程存活信号,不是 channel 健康信号。** beat 与泵解耦,泵死锁/没武装,beat 照跳 → 在线谎报「可达」。这戳破了「合并 server 让 online 诚实反映可收推送」的设计前提:**同进程 ≠ 同生死**。
2. **`server.ping()` 是干净的主动探针,且精确等价于「channel 现在通不通」**(同管道,实测耦合)——比被动的 `writableNeedDrain` 强:ping 主动小请求,**安静期(无消息)也能探**,不需先把缓冲写满。
3. teal-ibis 那条卡住,**根因已分辨 = 旧 alias 门**(非背压)——见下「决定性一步(已完成)」。其会话跑的是 `bbe43f9` 之前、`armChannelPump` 还有 `if(!alias)return` 门的代码;当前代码已删该门。

## 设计含义(待定方向)

让 online 如实反映 channel:beat 以 channel 健康为信号(可独立两 loop、靠信号耦合)——

```
channel loop（独立）：每 ~Ns 一次 server.ping({timeout})
    成功 → lastChannelHealthyTs = now         // 发布「channel 健康」信号（= channel 通）
    -32001 → 不更新（推不动）
beat loop（独立）：每 ~Ns 一次
    if (now - lastChannelHealthyTs < 阈值) beat(sid)  // 信号新鲜才打 → online；否则离线
```

代价(要认):持续推不动的会话 → 离线 → 锁可回收(合「能协调才配持锁」)、久了 death-GC;**但消息不丢**(inbox 排队、resume 后钩子投),resume → drain → 复通 → 在线。

## 决定性一步(已完成)——真实 CC idle 时读不读 stdin / 应不应 ping

受控 POC 用 InMemory/PassThrough **必然应答**、模拟不了真 CC。唯一没验的是:**真实 CC 在 idle(turn 之间 / 停在 Stop)时,到底读不读 stdin、应不应 server 的 ping?**

**做法(后台自跑,无需人工 resume)**:`channel-health-probe.mjs` 临时 env 门控挂进 `runStdio`(`INTERCOM_CHANNEL_PROBE=1`,用完即撤),后台起一个 **当前代码**(已无 alias 门 → 测的就是纯背压)的会话:
`claude -p --verbose --input-format stream-json --output-format stream-json`,经 FIFO 喂一条消息后 **hold 住 stdin 写端**(`sleep`)使其不 EOF → claude 做完一轮坐着 idle 等下一条;test namespace(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`)隔离、不污染真实协调。会话自己的 MCP server 每 3s `server.ping()` 自己的 CC,记 `{needDrain, bufLen, ping, rttMs}`。

**实测结论(`ping:ok`,2026-06-24)**:turn 头 ~3s 结束(`num_turns:1`),之后 **~45s idle 期每 3s 一次 ping 全部 `ok`、RTT 恒 1~2ms**,`writableNeedDrain:false`、`bufLen:0`。即:

> **真实 CC 在 idle 时照常读 stdin、对 server→client 请求秒应答(~2ms)。对 idle 会话 channel 完全可达,无背压。**

由此三点钉死:
1. **teal-ibis 卡住 = 旧 alias 门,不是背压**(idle 不背压已证)。当前代码删门后不复现。
2. **ping-beat 方向安全**:idle 活会话 ping 秒回 → channel-health 信号对健康 idle 会话保持新鲜 → **不会误判活会话离线**。
3. 背压死锁(`poc-backpressure` 证其机制真实)在实践中只在 CC **真的停读**(进程僵死 / 管道断 / 极端慢)时发生,正常 idle 不触发——这正是我们想要 ping-beat 标离线的那类。

**方法学诚实**:首跑探针的宽松 schema 写错(`{parse}`,但 SDK 用 `.safeParse()`),应答其实秒回、却被误记成 `TypeError`(`afterMs` 恒 2~3ms 已暴露应答到达极快、非超时)。改 `EMPTY={safeParse:(d)=>({success:true,data:d})}` 后复跑得干净 `ping:ok rttMs:2`。两跑同结论,后者为准。顺带证实:**新起的 `claude` 进程直接读当前插件源码**(第二次 `EMPTY` 修复即时生效),`scripts/reload-plugins.sh` 只为热刷**已在跑**的会话。
