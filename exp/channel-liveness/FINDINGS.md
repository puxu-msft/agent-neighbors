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
3. teal-ibis 那条卡住,根因二选一(尚未分辨):① 旧 alias 门没武装泵(其会话跑的是 `bbe43f9` 之前的代码);② 背压死锁。两者投递结果一样(消息滞留 new)。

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

## 仍欠的决定性一步(probe)

受控 POC 用 InMemory/PassThrough **必然应答**,模拟不了真 CC。唯一没验的:**真实 CC 在 idle(turn 之间 / 停在 Stop)时,到底应不应答 server 的 ping / 读不读 stdin?**

- 若**应答**:idle CC 一直在读 → ping 通 → teal-ibis 卡住是 alias 门(非背压),且 ping-beat 不会误判活会话离线。
- 若**不应答**:背压成立 → ping-beat 能如实标离线。

→ `channel-health-probe.mjs`:会话自己的 server 周期 ping 自己的 CC + 记日志(RTT/超时 + writableNeedDrain)。临时挂进 `runStdio`(env 门控、只读日志、不动投递),resume 一个会话坐着 idle,看 idle 期 ping 通不通。**在拿到这条之前,ping-beat 方向有信心、但「idle CC 读不读」不下结论。**
