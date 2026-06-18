# MCP 强制等待 / 超时机制 — 调查结论

> 问题:Claude Code 是否支持「强制等待的 MCP call,永远不会因超时而跳过、去做后续任务」?hook 能否辅助?
> 对象:CC `2.1.175`(native-binary,Bun 编译单文件,JS 明文嵌 `.bun` 段)。证据见 [artifacts/](artifacts/)。
> 复跑:`scripts/probe-cc-timeout.sh`(二进制取证)+ `node scripts/drive-blocking.mjs`(活体演示)。

## TL;DR

| 问 | 答 |
|---|---|
| MCP call 能被强制等待吗? | **能**——在超时预算内,模型/主循环对一个 tools/call 是**同步阻塞**的:它 `await Promise.race([callTool, 超时])`,不会「先跳过这个 call 去干别的、回头再收」。 |
| 能「永不超时」吗? | **不能**。永远有一条硬墙钟超时。默认 ≈ **27.8 小时**,可调,但**硬上限 ≈ 24.8 天**(int32 ms),且 MCP **progress notification 也无法延长它**。 |
| 超时了会「静默跳过」吗? | **不会**。超时是 `reject` 成一条**显式错误结果**(`MCP server "X" tool "Y" timed out after Ns`)回灌给模型,模型带着这条错误继续,而不是当无事发生。 |
| 想要「等很久 / 等到条件成立」的正确姿势? | **不要阻塞 tools/call**,改用 **hook**:CC 的 `asyncRewake` 后台阻塞 watcher(本项目 `idle-rewake.mjs` 就是),或 `Stop` 钩子 `exit 2` 挡停续跑。这条路**不受 MCP 超时上限约束**,且让会话能 idle/结束而非死等。 |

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

## 四、hook 能否辅助——能,而且是更对的路(本项目现成答案)

直接阻塞 tools/call 来「等很久」是下策:占着一个工具调用、模型回合卡死、还撞 24.8 天天花板。本项目(neighbors)**故意不走这条**——见 `send-core.mjs` 注释「hook 模式(默认)…由 idle-rewake 复合谓词自动唤醒——**无 Bash 悬空引用**」,这句正是当年**放弃阻塞式等待、改投 hook**的脚注。

正确姿势是用 hook 把「等待」与「占着一个 call」解耦:

1. **`asyncRewake` 后台阻塞 watcher**(本项目 `idle-rewake.mjs`)
   - `hooks.json` 里 Stop/SessionStart 钩子声明 `"asyncRewake": true`;CC 把该脚本作为**后台进程拉起并保活**,脚本 `await runWatcher(...)` **阻塞不返回**。
   - 它的 **`process.exit(2)` 才是唤醒信号**——条件(未读消息 / lock 释放 / reply 到达 / 超时)满足时退出,CC 据此唤醒会话。
   - 这条阻塞**不受 MCP tools/call 超时约束**,而是受它自己的 `idleWatchTimeout` 配置(本项目默认 60s 一拍轮询兜底 + inotify/keyspace 即时边沿)。会话可以正常 idle / Stop,被唤醒时再回来,而不是死握一个 call。

2. **`Stop` 钩子 `exit 2` 挡停**——「在条件 X 成立前不许结束这一回合」的原语:Stop 钩子返回非零会阻止停止、把模型带着续跑。

3. **两者职责**:`asyncRewake` 负责「idle 时把会话叫醒」,Stop-block 负责「别让它在拿到内容前停下」。本项目把这套写成了 peek-only(只唤醒不投递)+ single-committer(内容由被唤醒回合的下一个生命周期钩子投递),细节见 `docs/wake-direction-keep-asyncrewake.md` §7。

代价(本项目称「盲动窗口」):asyncRewake 的唤醒铃是 hooks.json 里写死的**静态串**,**不含**消息正文;真内容要等被唤醒回合的下一个钩子(PostToolUse/Stop)才到。即「叫醒」与「内容到手」之间隔了一个钩子边界,这期间模型可能盲动。本项目用 channel 推送(content-at-wake)作为可选加速来补这层,详见 `docs/wake-direction-keep-channel.md`。

## 五、给提问场景的直接建议

- **要「这个 call 在 N 之内必须等到结果」**:让 MCP server 自己阻塞到结果就绪再返回,并把 `.mcp.json` 该 server 的 `timeout` 设到你需要的上限(≤ 24.8 天)。模型在此窗口内被强制等待;超时则收到显式错误(可重试/降级),不会静默跳过。**别指望 progress notification 续命。**
- **要「等到某外部条件成立,可能很久 / 不确定多久」**:不要阻塞 call。用 `asyncRewake` watcher(参照 `idle-rewake.mjs`)让会话 idle、条件成立时 `exit 2` 唤醒;或用 `Stop` 钩子 `exit 2` 在条件未满足时挡停续跑。这条没有 24.8 天天花板,且不浪费一个挂死的工具调用。

## 复跑

```bash
# 1) 二进制取证(默认对象=本机 CC 2.1.175;换版本改脚本里 BIN 或传参)
./scripts/probe-cc-timeout.sh [path-to-claude-binary]
# 2) 活体阻塞演示(零依赖,node)
node scripts/drive-blocking.mjs
```
