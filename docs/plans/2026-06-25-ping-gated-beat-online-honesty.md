# ping-gated beat:让 online 诚实反映 channel 健康

## Context（为什么做）

今天 `startBeatLoop`（`mcp/intercom-server.impl.mjs:473`）每 15s 无条件写 Redis beat 键,判据只是「MCP server 进程活着」。但 beat 写 Redis、channel 推送写 stdout——**不同命**:server→client 的 stdout 管道若 wedged(CC 停读),beat 照跳 → 同伴显示 ONLINE → 它的锁永不回收、消息推不动却无人知。这正是 06-24「合并 server 让 online 诚实反映可收推送」那句**断言了却没证明**的缺口(§8:144)。

本轮已用后台实验钉死(`exp/channel-liveness/FINDINGS.md`):**真实 CC 在 idle 时照常读 stdin、对 `server.ping()` ~2ms 秒应答**;且 POC 证明**背压下 SDK `request({method:'ping'},…,{timeout})` 会在 `timeoutMs` 准时 reject(-32001)**(timer 在 protocol.js:714 于 send 之前 armed)。所以 ping 是一个安全、精确、idle 不误判的「channel 投递是否健康」探针。

**目标**:beat 改为「每拍先用 ping 证明 channel 通,通了才打 beat」。wedged channel → ping reject → 跳过 beat → 45s(`livenessTtl`)后会话在各处自动翻 DEAD(presence/锁回收/GC),**无需改任何其它代码路径**。

**精度边界(写进文档别夸大)**:ping 由 CC 的 MCP 客户端传输层应答,证的是「stdin 在读、管道通 = 推送收得到」(**能收推送**轴),**不证** Claude 主循环在推进(**能动手**轴)。所以这只诚实化「能收推送」这一轴,§10.1:174 关于「能动手」的天花板保留。

## 设计:Option A —— ping-then-beat 单循环

每个 beat tick 先探 channel、通了才打。比 FINDINGS 里草拟的「双循环+共享信号」(Option B)更简单且行为等价——B 的去抖动被现成的 45s `livenessTtl` 容差吸收(已容 ~2 连跳),B 多出共享可变态+第二个 timer+阈值常量却无行为收益。除非将来要「比 45s 更快地翻 DEAD」才回头看 B。

**对抗复审已加固(3 blocker + 2 should-fix 已并入下文)**:
- **真 zod schema 非手搓 shim**(B1):SDK 用 `safeParse(resultSchema, …)` 自由函数(zod-compat.js)、对 z3/z4 分派;手搓 `{safeParse}` 只因「无 `_zod` 被当 z3」而**侥幸**生效、一次 SDK 升级就静默失效。改用 `_deps.mjs` 已导出的 `z` 建 `z.object({}).passthrough()`(真 schema、稳)。
- **超时默认 5000ms 非 2000**(B2):idle 实测 2ms,但 5s 给「合法大推送/CC 偶发繁忙」留头;**单次慢 ping 不会误判离线**——45s/15s 窗口本就要 3 连续失败才翻 DEAD(固有 3-strike 容差),故无需显式 K-of-M 状态,文档写明此容差即可。
- **必做集成测试非可选**(B3):真 `Server` 接不排空的 PassThrough 造背压 → 断言 `channelHealthy` 在 ~timeout 内 false、排空时 <50ms true。单测 mock 抓不到「schema 坏/timer 不触发」。
- **锁语义权衡显式化**(SF4,文档项):见下「文档」。

## 编辑（逐文件）

1. **`lib/config.mjs`** —— 在 `livenessTtl`(~21 行)旁加 getter,沿用 `intOption(key, def)`(`>0` 守卫)模式:
   ```js
   export const channelPingTimeoutMs = () => intOption('CHANNEL_PING_TIMEOUT_MS', 5000)
   ```
   env/选项名 `CLAUDE_PLUGIN_OPTION_CHANNEL_PING_TIMEOUT_MS`,默认 **5000ms**。注释:per-tick `server.ping()` 探针预算;idle CC ~2ms 应答,5s 给合法大推送/CC 偶发繁忙留头,且 « 15s beat 间隔(无 tick 堆积);单次失败靠 45s/3-beat 窗口吸收。**`intOption` `>0` 守卫**:测试设 `=0` 会静默回落 5000、负值同样回落——测试要小超时须用小正整数。

2. **`mcp/channel-server.impl.mjs`** —— 在 `pushOne`(~25 行,已用 `server.server`)旁加导出 + 引 `z`/config(本模块现仅 `server.server.notification`、不引 SDK 类型;`_deps.mjs` 已导出 `z`):
   ```js
   import { z } from './_deps.mjs'
   import { channelPingTimeoutMs } from '../lib/config.mjs'
   const PING_OK = z.object({}).passthrough() // 真 zod schema：SDK 经 safeParse(resultSchema,…) 校验；ping 应答恒 {}
   export async function channelHealthy(server, timeoutMs = channelPingTimeoutMs()) {
     try { await server.server.request({ method: 'ping' }, PING_OK, { timeout: timeoutMs }); return true }
     catch { return false } // 超时(-32001)/Not connected/任何错 → 不健康
   }
   ```

3. **`mcp/intercom-server.impl.mjs`** ——
   - 第 22 行已有 `import { armChannelPump } from './channel-server.impl.mjs'`,**扩成** `import { armChannelPump, channelHealthy } from './channel-server.impl.mjs'`(同一静态 import,零新增解析风险;实现时确认 L22 确为静态)。
   - `startBeatLoop(sid, intervalMs = 15000)` → `startBeatLoop(server, sid, intervalMs = 15000)`;`if (!sid) return null` 保持最前;tick 改 async:
     ```js
     const tick = async () => { if (await channelHealthy(server)) beat(sid).catch(() => {}) }
     tick().catch(() => {})
     return setInterval(() => { tick().catch(() => {}) }, intervalMs)
     ```
   - 第 493 行调用 → `startBeatLoop(server, sessionId())`(`server` 已在 491 connect、在 scope)。

**下游零改动**(已核实):beat 停 → `freshness` 超 `livenessTtl()` → `aliveStateFromRec` 判 DEAD → presence(`onlineAliases`)/锁(`locks.mjs::reclaimable`)/GC(`gc.mjs`)全自动跟随。

## 测试（bun test，在 plugins/intercom 下）

- **`tests/mcp-beat.test.mjs`** —— 5 处 `startBeatLoop(...)` 调用补 mock server 首参;mock:`healthyServer={server:{request:()=>Promise.resolve({})}}`、`unhealthyServer={server:{request:()=>Promise.reject(new Error('timed out'))}}`。新行为断言(观测量 = `(await readSelf(sid)).beat_ts`,沿用现有 helper):
  1. healthy → `beat_ts` 前进(现有立即-beat 测试改用 healthyServer)。
  2. **unhealthy → `beat_ts` 不前进**(写 self 取 before;`startBeatLoop(unhealthyServer,'s1',20)`;等 ~80ms 数拍;断言 `after===before`;`finally` 清 timer)。
  3. (可选高价值)recovery:先 reject N 次后 resolve → beat_ts 先滞后复进,演示 wedged→DEAD→恢复→ONLINE。
  - `if(!sid)→null` 测试保留(server 可传任意 mock)。
- **`tests/channel-server.test.mjs`** —— 加 `channelHealthy` 单测:healthy mock→`true`、reject mock→`false`(沿用 `spyNotifications` 同款 `server.server.*` stub 风格)。断言**行为**非模板文本。
- **`tests/channel-health-backpressure.test.mjs`(新,必做集成测试 B3)** —— 真 `Server`(经 `_deps`/SDK)接 `PassThrough`(借 `exp/channel-liveness/poc-*` 同款 highWaterMark 小缓冲)。两断言:① 假 CC 正常排空 → `channelHealthy(server)` 在 <~50ms `true`;② 假 CC **停读 + 灌满缓冲** → `channelHealthy(server, 300)` 在 ~300ms 内 `false`(真实背压-超时路径)。这条同时验真 `PING_OK` schema 走通真 SDK `safeParse`、且超时确在 send 之前 armed——单测 mock 抓不到的两件事。

## 文档 / 记忆回写（活文档纪律）

- **`docs/ARCHITECTURE.md`**:§10.1:172(beat 单一源定义)、§6:108(二态存活语义)、§8:144(「同源…诚实反映可收推送」——现由 ping 真正兑现)、§8:152(pump 旁记 ping 探针)、§10.1:174(天花板:仅就「能收推送」轴收窄,「能动手」轴保留)。**精度别夸大**:ping 证「传输层在读、管道可排空 = 推送送得到」,**不证** CC 已启用 channel 补丁、会渲染/据此行动。指向 `exp/channel-liveness/FINDINGS.md` 作证据出处;SDK 行号锚 `dist/esm/shared/protocol.js`(_setupTimeout 714 / send 743)。
- **锁语义权衡(SF4)**:在 §10.1 / §11 显式记:ping-gated beat 使「stdout wedged 但进程活」的持有者 45s 后翻 DEAD → 其 advisory 锁被回收。这**收窄了** `lockMaxHoldTtl` 注释里的「进程活≠循环推进」天花板的**channel 子轴**(stdout 不通这一类现可自动回收,不再只能靠 `lockMaxHoldTtl` 钝器),但引入**「wedged 持有者恢复后仍以为持锁」的 at-most-one-holder 松弛**(分区下双持窗口)。**本轮仅文档化** + 指 `lockHeldByMe`(locks.mjs:118)作恢复后重核的未来加固点;不在本 plan 内实现锁租约重校验。
- **`CHANGELOG.md`**:底部追加 `## …（06-25）` 块,`>` 引语「强化 06-24『存活收口单 beat 源』:beat 现仅在 channel 经周期 `server.ping()` 证明健康时才打」;`### Changed` 记机制、`### 已知取舍` 记 ping 失败语义(持续推不动→离线→锁可回收、消息不丢)+ 锁松弛权衡 + `beat()` 自身仍非超时保护(pre-existing、正交)、收尾测试计数行。新增 `CHANNEL_PING_TIMEOUT_MS` 选项登记进选项表/§配置枚举,勿成孤儿。
- **`docs/memory/`**:新增一条「idle CC 秒应 ping / ping-gated beat」经验(含「ping 证管道非主循环」精度),更新 `MEMORY.md` 索引(channel/beat 区,~38/46 行)。顺手修 `storage-1b-carried-followups.md:48` 把 `NEIGHBORS_PROJECT_DIR` 纠为 `INTERCOM_PROJECT_DIR`。

## 协调与提交（共享树）

- 开工 `send` 预告将碰 `intercom-server.impl.mjs`/`channel-server.impl.mjs`/`config.mjs`/两测试/文档,确认零重叠(当前同伴皆空闲,仍预告)。
- 细粒度 pathspec、每阶段落绿即提交(conventional commits;绝不 `git add -A`):① 机制+测试(一个绿单元)② 文档+记忆。
- 完成/报告前派独立对抗 subagent 复审达成共识。

## 验证（端到端）

1. `bun test`(plugins/intercom 下)全绿,含新「unhealthy→beat 不前进」「channelHealthy 真值」断言。
2. 测试命名空间隔离(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-…`)复用本轮已验过的后台手法:`channelHealthy` 对 healthy/wedged server 行为正确(可借 `exp/` PassThrough POC 造背压验真 reject)。
3. `git grep 'startBeatLoop('` 确认仅 runStdio + mcp-beat.test 两处随签名更新;无遗漏调用方。
