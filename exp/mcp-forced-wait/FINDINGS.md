# MCP 强制等待 / 超时机制 — 调查结论

> 问题:Claude Code 是否支持「强制等待的 MCP call,永远不会因超时而跳过、去做后续任务」?hook 能否辅助?
> 对象:CC `2.1.175`(native-binary,Bun 编译单文件,JS 明文嵌 `.bun` 段)。证据见 [artifacts/](artifacts/)。
> 复跑:`scripts/probe-cc-timeout.sh`(二进制取证)+ `node scripts/drive-blocking.mjs`(活体演示)。

## TL;DR(问题=**同步阻塞**:让 MCP call 把会话上下文卡死、模型原地等结果,如 "Wait For Tool Result")

| 问 | 答 |
|---|---|
| MCP call 能**同步阻塞**会话上下文吗? | **能,而且是唯一可能**——MCP 工具调用**没有后台模式**(`run_in_background` 是 Bash 工具专属,MCP 没有),且 API 层 `tool_use → tool_result` 契约强制:模型这一回合不拿到 `tool_result` **无法**产出后续内容、**无法**去做后续任务。CC 主循环 `await Promise.race([callTool, 超时])` 就停在这。**真 CC headless 实测见 §三**。 |
| 能「永不超时」吗? | **不能**。永远有一条硬墙钟超时。默认 ≈ **27.8 小时**,可调(`.mcp.json` 的 `timeout` / `MCP_TOOL_TIMEOUT`),但**硬上限 ≈ 24.8 天**(int32 ms),且 MCP **progress notification 也无法延长它**。「永不」做不到,但 25 天对实用而言≈无限。 |
| 超时了会「静默跳过」吗? | **不会**。超时是 `reject` 成一条**显式错误结果**(`MCP server "X" tool "Y" timed out after Ns`)回灌给模型,模型带着这条错误继续,而不是当无事发生、跳去下一个任务。 |
| 怎么让它「尽量久地同步等」? | 把该 server 在 `.mcp.json` 的 `timeout` 设到你要的上限(≤ 24.8 天),让 MCP server 自己阻塞到结果就绪再返回。会话在此窗口内被**真正同步卡住**。**别指望 progress notification 续命。** |
| hook 能辅助这个**同步**阻塞吗? | 能,但不必要也不能突破上限。hook 命令本身是**同步**跑、会把这一回合卡住(`PreToolUse` 在工具前、`Stop` 在收尾),所以「阻塞式 hook 命令」是**第二根同步等待杠杆**;但它有自己的 hook 超时,且**无法延长 MCP call 的超时**。你要的同步等待,MCP call 自己就够,hook 不是必需品。异步唤醒(`asyncRewake`)是**另一条路、本场景不要**,见 §四仅作对照。 |

## 一、CC 对 tools/call 的超时策略(二进制取证,权威)

超时解析函数(`ek5`,stdio tools/call 用):

```js
function ek5(H){
  let $ = parseInt(process.env.MCP_TOOL_TIMEOUT||"", 10),
      K = (H?.timeout!==void 0 && H.timeout>=1000 ? H.timeout : void 0)  // ① per-server .mcp.json 的 timeout 字段(≥1000 才生效)
        ?? ($>0 ? $ : void 0)                                            // ② 环境变量 MCP_TOOL_TIMEOUT
        ?? tk5;                                                          // ③ 默认 tk5
  return Math.min(Math.max(K, 1000), sn7)                               // 下限 1s,上限 sn7
}
```

实测常量(CC 2.1.175):

| 常量 | 值 | 含义 |
|---|---|---|
| `tk5` | `1e8` ms ≈ **27.78 小时** | stdio tools/call 的**默认**超时(什么都不设时) |
| `sn7` | `2147483647` ms ≈ **24.85 天** | **硬上限**——`Math.min` 顶,你设再大也被夹到这 |
| `in7` | `60000` ms = **60s** | 远程/SSE(HTTP)server 的另一套默认(`en7` 用) |
| 下限 | `1000` ms | per-server `timeout < 1000` 被忽略,回落到 env/默认 |

per-server 字段的官方语义串(直接读自二进制):

> *"Per-server tool-call timeout in milliseconds. Overrides the MCP_TOOL_TIMEOUT environment variable for this server. **Hard wall-clock limit per call; progress notifications do not extend it.** Values below 1000ms are ignored."*

**「progress notifications do not extend it」是关键**:MCP 协议本身有 progress notification 机制(本意是长任务定期报进度、续命),但 CC 明确**不**用它延长超时。所以「靠服务端不停发 progress 来永不超时」这条路被堵死。

优先级:`.mcp.json` 的 `timeout` 字段 > `MCP_TOOL_TIMEOUT` 环境变量 > 默认 `tk5`,最后统一夹进 `[1s, 24.8 天]`。

## 二、超时触发时发生什么(reject,不是跳过)

```js
let W = ek5(q),                         // 解析出的超时 W
    V = new Promise((b, p) => {
      setTimeout(() => p(new Jf(
        `MCP server "${x}" tool "${U}" timed out after ${Math.floor(F/1000)}s`,
        "MCP tool timeout")), W, ...)
    }),
    h = await Promise.race([ H.callTool(...), V ]);   // call 与超时边赛跑
```

- tools/call 是 `Promise.race([callTool, 超时])`。**在 W 之内,主循环就停在这个 await 上**——这就是「强制等待」:不会丢下这个 call 去推进后续任务。
- W 到了,超时边 `reject` → 模型收到一条 **`isError` 的工具结果**(明文 "timed out after Ns")。这是**显式失败**,模型会看到并据此决策,**不是**「静默跳过、当 call 不存在」。

### 30s 看门狗的真相(别被误导)

call 期间有个 `setInterval(…, 30000)`,但它**不是 30s 中止**:

```js
X = setInterval(() => {
  w8($, `Tool '${_}' still running (${b}s elapsed)`);        // 每 30s 打一条「还在跑」心跳日志
  if (L.armedAt > 0 && Date.now() - L.armedAt > 90000)        // 仅当传输已报错(armedAt>0)且 >90s
    P(new Jf(`...transport dropped mid-call...`, "MCP transport lost mid-call"))
}, 30000);
```

健康的静默阻塞 stdio server:`armedAt` 恒为 0 → 永不命中中止分支 → 只是每 30s 记一条 "still running (Ns elapsed)"。真正的 transport-drop 中止只在传输层真出错后 90s 才兜底。**所以一个老实阻塞、不报错的 server,唯一的天花板就是上面那个 W。**

## 三、活体演示(`drive-blocking.mjs`,复刻 CC 的 race)

手搓一个 stdio MCP server(`blocking-mcp-server.mjs`,`sleep(ms)`,`ms<0` 永不返回),驱动端照抄 CC 的 `Promise.race([callTool, 超时])`。三场景(完整输出见 [artifacts/demo-run.txt](artifacts/demo-run.txt)):

| 场景 | sleep(ms) | 客户端超时 | 结果 |
|---|---|---|---|
| A 预算内 | 1500 | 10000 | **RESPONSE 胜出**——客户端被真正强制等满 1.5s 才拿到结果。强制等待成立。 |
| B 超预算 | 5000 | 2000 | **TIMEOUT 边胜出**——2s 抛 "timed out after 2s",而服务端那个 call 此刻**仍 pending**。 |
| C 永不返回 | -1 | 1500 | **TIMEOUT 边胜出**——服务端 call 永远挂着,唯一止血点是客户端超时策略。 |

证明:**服务端可以把一个 call 挂起任意久(甚至永远);能不能「永不超时」纯粹由客户端策略决定,而 CC 这边那个策略(`ek5`)有硬上限。**

## 三、真 CC headless 端到端实证(同步阻塞,决定性)

不只协议层模拟——直接用本机 `claude -p`(2.1.175)挂上面那个阻塞 server 跑了两场,证明**真实会话上下文被同步卡住**。命令见 [scripts/run-cc-e2e.sh](scripts/run-cc-e2e.sh),原始输出见 [artifacts/exp1-out.json](artifacts/exp1-out.json) / [exp2-out.json](artifacts/exp2-out.json)。

```bash
# 实验1:server 挂起 8s,MCP_TOOL_TIMEOUT=3000 → 预期 ~3s 同步卡住后超时报错
MCP_TOOL_TIMEOUT=3000 claude -p "Call mcp__wait__sleep with ms=8000. Report exactly what it returned." \
  --mcp-config mcp-config.json --strict-mcp-config --allowedTools "mcp__wait__sleep"
# 实验2:server 挂起 5s,MCP_TOOL_TIMEOUT=20000 → 预期同步等满 5s 拿到结果
MCP_TOOL_TIMEOUT=20000 claude -p "Call mcp__wait__sleep with ms=5000. ..." ...
```

| 实验 | server sleep | MCP_TOOL_TIMEOUT | 模型最终拿到的工具结果 | 结论 |
|---|---|---|---|---|
| 1 | 8000ms | 3000ms | **`MCP server "wait" tool "sleep" timed out after 3s`** | 会话被同步卡住 3s,超时边 reject 成显式错误回灌模型(措辞与 §一逆出的二进制模板**逐字一致**),**非静默跳过** |
| 2 | 5000ms | 20000ms | **`slept 5000ms`** | 超时预算内,会话**同步等满 5s** 才拿到结果继续 |

两场都证明:模型在工具返回(或超时)前**无法**产出后续内容、无法去做别的——这正是「Wait For Tool Result」式同步阻塞。实验1还坐实了「超时=显式错误,不是悄悄跳过」。

## 四、(对照,非本场景)若你**不**要同步死等——hook 异步唤醒

> 本节只为对照存档。**你的诉求是同步阻塞,用 §三 那条(MCP call 自己同步阻塞 + 调大 `timeout`)即可,不要碰这节。** 这里记的是「等待不确定多久、且不想冻住会话」的另一条路。

同步阻塞一个 tools/call 的固有代价:整个会话回合被冻住、且撞 24.8 天天花板。如果你能接受「会话先放手、条件成立再被叫回」(即放弃同步),neighbors 用 hook 把「等待」与「占着一个 call」解耦:

1. **`asyncRewake` 后台阻塞 watcher**(本项目 `idle-rewake.mjs`)
   - `hooks.json` 里 Stop/SessionStart 钩子声明 `"asyncRewake": true`;CC 把该脚本作为**后台进程拉起并保活**,脚本 `await runWatcher(...)` **阻塞不返回**。
   - 它的 **`process.exit(2)` 才是唤醒信号**——条件(未读消息 / lock 释放 / reply 到达 / 超时)满足时退出,CC 据此唤醒会话。
   - 这条阻塞**不受 MCP tools/call 超时约束**,而是受它自己的 `idleWatchTimeout` 配置(本项目默认 60s 一拍轮询兜底 + inotify/keyspace 即时边沿)。会话可以正常 idle / Stop,被唤醒时再回来,而不是死握一个 call。

2. **`Stop` 钩子 `exit 2` 挡停**——「在条件 X 成立前不许结束这一回合」的原语:Stop 钩子返回非零会阻止停止、把模型带着续跑。

3. **两者职责**:`asyncRewake` 负责「idle 时把会话叫醒」,Stop-block 负责「别让它在拿到内容前停下」。本项目把这套写成了 peek-only(只唤醒不投递)+ single-committer(内容由被唤醒回合的下一个生命周期钩子投递),细节见 `docs/wake-direction-keep-asyncrewake.md` §7。

代价(本项目称「盲动窗口」):asyncRewake 的唤醒铃是 hooks.json 里写死的**静态串**,**不含**消息正文;真内容要等被唤醒回合的下一个钩子(PostToolUse/Stop)才到。即「叫醒」与「内容到手」之间隔了一个钩子边界,这期间模型可能盲动。本项目用 channel 推送(content-at-wake)作为可选加速来补这层,详见 `docs/wake-direction-keep-channel.md`。

## 五、给提问场景的直接建议(同步阻塞)

- **要「这个 call 同步卡住会话、在 N 之内必须等到结果」(本场景)**:让 MCP server 自己阻塞到结果就绪再返回,并把 `.mcp.json` 该 server 的 `timeout` 设到你需要的上限(≤ 24.8 天 = `2147483647`)。模型在此窗口内被**真正同步强制等待**(§三已实证);超时则收到**显式错误**(可重试/降级),不会静默跳过。**别指望 progress notification 续命。** 注意 `timeout < 1000ms` 会被忽略、回落到默认。
- **若想「同步等到某外部条件」**:把那个条件做进 MCP server 的工具实现里——工具内部 poll / 阻塞直到条件成立再返回(就像本实验的 `sleep`,只是把「睡 N ms」换成「等条件」)。会话照样被同步卡住,天花板仍是那 24.8 天。
- **只有当你愿意放弃同步、接受「会话放手再被叫回」** 时,才看 §四 的 hook 异步唤醒。

## 六、补充实证(2026-06-23,CC `2.1.178`):取消信号**送达服务端** —— 超时与中断都发 `notifications/cancelled`

> 原 §一~§三只证了「超时=回灌模型一条显式错误」(**客户端**视角)。但**没回答**:CC 超时/中断一个 tools/call 时,**会不会通知 MCP server**(发 `notifications/cancelled`、触发服务端请求 abort 信号)?这对「server 端长阻塞 handler 能否优雅收尾、不留孤儿资源」是命门。本节用活体 e2e 补上。

**为什么重要**:若一个工具内部长阻塞(如 `lock(wait)` 等锁、轮询外部条件),且**去掉自定超时**改靠 CC 的 MCP 超时兜底——那么 handler 必须能**得知**调用被取消,才能释放它占的资源(订阅、watcher、连接)。若 CC 只在客户端本地放弃、**不**通知 server,handler 会永远 `await` 下去 → 孤儿资源 + 挂死的 Promise。

**方法**:探针 server(`scripts/cancel-probe-server.mjs`)记录**每一条入站 JSON-RPC**,`sleep(ms)` 挂起不提前返回;用真 CC `2.1.178` 跑两场,看 server 收到什么。

| 场景 | 触发 | server 收到 | reason 串 |
|---|---|---|---|
| **超时** | `MCP_TOOL_TIMEOUT=6000`,工具 sleep 60s | ✅ `notifications/cancelled`(`requestId` 对上) | `McpError: MCP error -32001: Request timed out` |
| **用户中断** | 超时设 300s(不触发),调用在飞时向 claude 进程 `SIGINT` | ✅ `notifications/cancelled` | `AbortError: user-cancel` |

证据(probe.log,超时场景):
```
[probe +8.6s]  IN tools/call id=2 (sleep ms=60000)
[probe +14.6s] IN notifications/cancelled {"requestId":2,"reason":"McpError: MCP error -32001: Request timed out"}
```
中断场景:
```
[probe +3.7s]  IN tools/call id=2
[probe +10.7s] IN notifications/cancelled {"requestId":2,"reason":"AbortError: user-cancel"}
```

**结论**:**两种取消路径(墙钟超时 / 用户中断)CC 都可靠地给 MCP server 发 `notifications/cancelled`**,MCP SDK 据此触发服务端该请求的 abort 信号(`RequestHandlerExtra.signal`)。二进制侧亦印证 SDK 有发取消的逻辑:`this._transport.send({method:"notifications/cancelled",params:{requestId,reason}})`(请求 abort 时)。

**对设计的直接含义**:一个 server 端长阻塞 handler **可以安全地去掉自定超时**(`timeoutMs:0`),把上限交给 CC 的 MCP 超时(默认 ≈27.78h、可调至 ≈24.8 天),**前提是把 `extra.signal` 接进内部等待原语**——超时或中断时 abort 触发 → handler 在 `finally` 释放资源 → **零孤儿**。本仓库 `lock(wait)` 改造即据此(见 `plugins/intercom/docs/ARCHITECTURE.md` §10)。

复跑:`node scripts/cancel-probe-server.mjs` 作 MCP server 挂到 `claude -p`,短 `MCP_TOOL_TIMEOUT` 触发超时 / 调用在飞时 `kill -INT` 触发中断,读 `artifacts/cancel-*.txt`。

## 复跑

```bash
# 1) 二进制取证(默认对象=本机 CC 2.1.175;换版本改脚本里 BIN 或传参)
./scripts/probe-cc-timeout.sh [path-to-claude-binary]
# 2) 协议层活体阻塞演示(零依赖,node,无需真 CC)
node scripts/drive-blocking.mjs
# 3) 真 CC headless 端到端同步阻塞实证(需登录的 claude)
./scripts/run-cc-e2e.sh
```
