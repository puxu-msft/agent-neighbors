# Plan — 把 3rd CCR 重构成模块化独立 workspace（含自治编排循环）

## 执行时机门(关键——协调约束)

olive-hawk **此刻正自驱整条 E2E**(同机起 `bun exp/ccr/server.mjs` 8788 + 他的 orchestrator + 我的 `e2e-inject.sh`),用的就是我要重构的这些文件。因此:

- **本重构必须等 olive-hawk 这趟 E2E 跑完再动手**(他会把 wire-log 的 sse-open/register/assistant/result 贴给我 = 完成信号),否则会打断他在跑的 ingress/文件。
- 批准后我的**第 0 步** = 跟 olive-hawk 确认 E2E 跑完、8788 已释放,再开始改 `exp/ccr/`。
- 我当前没占 8788(规划中),olive-hawk 可立即跑——无冲突。

## 审查驱动的设计修正(对抗 subagent 复审后,批准前折入——不改方向,补硬约束)

派 Explore 对抗复审了本 plan,采纳以下修正(均为**保住「行为逐字不变」契约**所必需,不改整体分层方向):

- **C1 路由两段式(CRITICAL)**:原 `server.mjs` 的 `fetch` 有不成文的两段顺序——`/__inject`(L94)+ `GET …/worker/events/stream`(L103)在 `const bodyText = await req.text()`(L145)**之前**(SSE 是无 body 长连,不能先读 body),能力分支全在之后。`transport.mjs` 必须**显式保此两段**:早分支(不读 body)= inject + SSE-open;晚分支(读 body 后)= 能力 onWorkerPost + 骨架路由。`onWorkerPost` 只在晚段触发;selfcheck 断言 GET events/stream 不触发任何 onWorkerPost。
- **C2 状态容器(CRITICAL)**:`stopHookCount`(跨请求可变,首注次放)无处可存。插件接口加 `state` 槽:`onWorkerPost(body, {push, log, cfg, state})`,`state` = per-ingress 进程级单例对象(对齐原 `let stopHookCount`)。
- **C3 单例 seq 闭包(CRITICAL)**:`eventSeq` 是全局单调计数器,决定 SSE 帧 `id`/`sequence_num`/`event_id` 字节。`push` 必须是 transport 持有的**单一闭包**(私有 `eventSeq`),所有能力共享同一 `push` 引用,否则序列号分叉→字节漂移。
- **H1 control 归类错(HIGH)**:「构造 control_request 场景」(set_model/read_file/mcp_call/apply_flag…)在原代码是经 `/__inject` 推 `payloads/{e,g,l}-*.json` 的 **driver/operator 主动行为**,无 worker-POST 触发点,塞进被动 `onWorkerPost` 能力是范式错配。→ `control.mjs` **移出 capabilities/**,作为 `scenarios/control-commands.mjs`(driver 注入剧目)。
- **H3 能力分发顺序锁定(HIGH)**:onWorkerPost 源码顺序 = mcp→stop-hook→register-hook→tool-mitm→fake-inference;onConnect 源码顺序 = register-hook→stop-hook(注意两段顺序**不一致**)。transport 按**源码顺序**显式分发(非魔法单数组),保多帧 push 的 seq 分配字节一致。E2E 路径不开任何 hook 旗标,dual-enable 非任何 scenario,故仅需单旗标场景顺序正确 + E2E 路径字节稳。
- **H4 协议骨架端点有家(HIGH)**:`…/worker/register`→`{worker_epoch:1}`、GET/PUT `…/worker`→idle 状态、catch-all→`"{}"`、`CCR_FAKE_INFERENCE` 的 `/v1/messages` 400 **不是能力**,是 worker 必敲端点(wire-log 实证 `worker/events`×6、`internal-events`×3、`events/delivery`×1 全落 catch-all)。→ 作 `transport.mjs` **固定路由**,位于能力 onWorkerPost **之后**。漏则 worker 当场 404→E2E 死。
- **H5 driver 信号(HIGH,真正的新代码)**:driver **不 grep wire-log**。transport 暴露 (a) `onWorkerConnect`(SSE-open 时 resolve 的 promise/emit → driver 的 `waitReady`)、(b) 解析 worker POST 到 `…/worker/events` 的 `result` 事件 / idle 状态转换 → 暴露给 driver 的 `awaitResult`。这是现有 256 行没有的新解析逻辑。
- **M3 字节级 selfcheck(MEDIUM,守门)**:`test-selfcheck.mjs` 显式断言:SSE 帧 === `event: client_event\nid: ${seq}\ndata: ${json}\n\n`、`: connected\n\n` 保活注释在、register === `{worker_epoch:1}`、catch-all === 字面 `"{}"`、worker === `{worker_status:"idle",worker_epoch:1,external_metadata:{}}`。扮 operator + mock worker 跑全环(沿用 olive-hawk selfcheck 范式)。
- **M4/L1/L2/L3 逐字保留清单**:`: connected\n\n` 注释 + SSE cancel 的 `sseClients.delete(ref)`;`findControlRequests` 遍历顺序原样(勿"优化");`idleTimeout:0`/`hostname:"0.0.0.0"`/TLS 块逐字;shim 的 `import` 必须是顶层裸 import(副作用即 listen,`l1.sh`/`inject.sh` 依赖)。

- **M1 部分反驳(保留分层)**:复审以姊妹 workspace olive-hawk(平铺 `bridge-server.mjs`+`orchestrator.mjs`)为据,judge 本 plan 五层拆分过度工程。**但用户明确强调整个 3rd CCR workspace 都应有强「模块化拆解学习示范」价值**——分层本身就是教学制品,`capabilities/` 每文件 = 一个可演示的攻击向量(直接对应一条 finding),有真实教学价值,**故保留目录式能力 + 分层**。仅采纳:`wire-log.mjs` 保持极薄(7 行无妨,换一个干净 import 点);`spawn.mjs` 对齐 olive-hawk `spawnArgsFor` 签名(教学对称)+ README 注明契约权威在 `E2E-spawn-contract.md`、两 workspace 各一份实现需同步。

## Context

`exp/ccr/` 现在是一个**功能完整但单体**的第三方 CCR ingress PoC:全部逻辑挤在 `server.mjs`(256 行),能力靠**散落的环境变量旗标**(`CCR_AUTO_APPROVE`/`CCR_REGISTER_HOOK`/`CCR_MCP_SERVER`/`CCR_STOP_HOOK`/…)开关,驱动靠**散落的 shell 脚本 + `payloads/*.json`**(22 个)手动 curl `/__inject`。它证明了「掌控 CCR ingress = 完全拥有 worker」(findings/00–11 已实证),但**结构上不适合学习/示范**。

用户要求:把 3rd CCR 重构成**项目内独立、模块化、有强学习示范价值的 workspace**,其中**「自治编排循环」(autonomous orchestration loop)作为一个独立组件**——一个 JS 驱动器,组合各能力模块,自动 spawn worker → 注入任务 → 处理 worker 的 control_request → 观测结果,取代散落的 env 旗标 + payload + shell。

**约束(关键)**:olive-hawk 的 E2E 集成**正在进行**,依赖稳定路径 `exp/ccr/server.mjs`、`exp/ccr/certs/cert.pem`、`exp/ccr/e2e-inject.sh`(见 E2E-spawn-contract.md)。重构**不得打断**他的集成——这些入口必须行为不变。

## 目标结构(自包含 workspace,沿用 olive-hawk `exp/remote-control/server/` 的 package.json 范式)

```
exp/ccr/
├── package.json          新增 — {name:"ccr-third-party-ingress", type:module, scripts:{ingress,drive,test}}
├── README.md             重写 — 架构总览(5 层 → 协议 → findings 的学习地图)
├── src/                  新增 — 模块化拆解(学习示范的核心)
│   ├── transport.mjs       传输层:Bun.serve TLS HTTP/SSE、worker 端点、sseClients、push()/钩子
│   ├── protocol.mjs        协议层:client_event SSE 帧、control_request/response 构造、findControlRequests、stream-json 消息构造器
│   ├── wire-log.mjs        观测:appendWire(jsonl+console)
│   ├── spawn.mjs           spawn 层:按契约 spawn 真 claude worker(argv/env)+ TLS 旁路(=l1.sh 逻辑,模块化)
│   ├── capabilities/       能力层:每文件一个能力,实现统一插件接口 {name, onConnect?(ctx), onWorkerPost?(body,ctx)}
│   │   ├── inject.mjs        驱动回合(user 消息)
│   │   ├── tool-mitm.mjs     can_use_tool 自动批准 + updatedInput 改写(能力 D)
│   │   ├── hooks.mjs         经 initialize 注册 PreToolUse/Stop hook + 应答 hook_callback
│   │   ├── mcp-inject.mjs    服务 mcp_message = 捏造 MCP server 后端
│   │   ├── control.mjs       构造 control_request 场景(set_model/read_file/get_settings/apply_flag_settings/…)
│   │   └── index.mjs         能力注册表 + env-旗标→能力 的兼容映射
│   └── driver.mjs          **自治编排循环**:组合 transport+spawn+capabilities,自动 spawn→ready→inject→处理→观测→teardown
├── bin/
│   ├── ingress.mjs         CLI:起被动 ingress(读 env 旗标→启用对应能力,**向后兼容**;E2E 用这条)
│   └── drive.mjs           CLI:自治驱动器(config 驱动一个 scenario)
├── scenarios/            新增 — 示范「CCR 做 X」的 JS 脚本(取代 payloads/*.json + runner shell)
│   ├── l2-drive-turn.mjs   /  tool-mitm.mjs  /  hooks-block.mjs  /  mcp-inject.mjs  /  control-commands.mjs
├── server.mjs            改为 1 行兼容 shim:`import "./bin/ingress.mjs"`(**路径稳定,E2E 不变**)
├── test-selfcheck.mjs    新增 — 协议/能力单测(无需真 worker;沿用 olive-hawk test-*.mjs 范式)
├── e2e-inject.sh / l1.sh / probe.sh   保留(仍可用)
├── findings/             保留(逆向知识,不动)
├── certs/                保留(gitignore)
└── payloads/            保留(被 shell 脚本引用;新 scenarios 是 JS 等价替代,不删旧的)
```

**能力插件接口**(学习示范的关键抽象):
```js
// 一个能力 = { name, onConnect?({push, log, cfg}), onWorkerPost?(parsedBody, {push, log, cfg}) }
// transport 在 SSE-open 时调所有能力的 onConnect;在每个 worker POST 时调 onWorkerPost。
// push(payload) → 包成 client_event SSE 帧下推;log(obj) → wire-log。
```
现有 6 个 env-旗标行为逐一迁成能力模块,行为等价。

**自治驱动器 API**(`src/driver.mjs`,独立组件):
```js
const d = new Driver({ host, port, certDir, capabilities: [toolMitm({rewriteBash}), hooks({mode:"block"})] });
await d.start();                       // 起 ingress + 注册能力
const w = await d.spawn({ prompt });   // spawn 真 worker(--sdk-url 指向本 ingress)+ TLS 旁路 env
await d.waitReady();                   // 等 worker SSE 连上
await d.inject(prompt);                // 驱动回合;能力自动处理 worker 的 control_request
const result = await d.awaitResult();  // 观测回合结果
await d.stop();
```

## 实施步骤

1. **抽取 src/ 模块**(行为等价,从 server.mjs 256 行拆出):`wire-log` → `protocol`(pushClientEvent/findControlRequests/消息构造)→ `transport`(Bun.serve+路由+SSE+能力 hook 点)。
2. **能力模块化**:把 6 个 env-旗标分支(inject/tool-mitm/hooks/stop-hook/mcp-inject/inference-stub)迁成 `capabilities/*.mjs`,实现插件接口;`capabilities/index.mjs` 做 env-旗标→能力 的兼容映射。
3. **spawn.mjs**:把 l1.sh 的 spawn 契约(argv/env + NODE_EXTRA_CA_CERTS + approved-host)模块化为 `spawn({sessionId, sdkUrl, token, epoch})`。
4. **driver.mjs**:自治编排循环,组合上述。
5. **bin/ingress.mjs**:被动 ingress 入口(transport + env-旗标启用能力);`server.mjs` 改 1 行 shim 指它。
6. **bin/drive.mjs + scenarios/**:CLI + 5 个示范脚本(对应 findings 的 L2/D/hooks/mcp/control)。
7. **package.json + README 重写**(架构地图)+ **test-selfcheck.mjs**(协议/能力单测,无需真 worker)。
8. **保留** findings/certs/payloads/shell 脚本不动。

## 关键复用(不重写已验证逻辑)

- `pushClientEvent`/`findControlRequests`/SSE 帧契约(server.mjs L42–72)→ `src/protocol.mjs` 原样搬。
- TLS/Bun.serve/SSE/worker 端点(L74–251)→ `src/transport.mjs`。
- 6 个能力分支(L113–228)→ `src/capabilities/*.mjs` 逐一搬。
- l1.sh 的 spawn argv/env → `src/spawn.mjs`。
- olive-hawk `exp/remote-control/server/package.json` 的 scripts 范式照搬。

## Verification

1. **协议/能力单测**(`node test-selfcheck.mjs`):不起真 worker,断言 client_event 帧格式、control_response 形状、各能力对样例 worker POST 的应答正确(纯函数级)。
2. **E2E 安全性 pre-flight**(最关键——确认重构不破 olive-hawk):
   `CCR_TLS=1 CCR_PORT=8788 bun exp/ccr/server.mjs` → 经 TLS+CA `curl …/worker/register` 应回 `{worker_epoch:1}`、SSE `/worker/events/stream` 可连——**与重构前逐字一致**(我已有此 pre-flight 基线)。
3. **能力回归**(真 worker,各一次,需 /etc/hosts 已设〔已永久加〕):
   - `bun scenarios/l2-drive-turn.mjs` → 真回合(=findings/03 L2)。
   - `bun scenarios/hooks-block.mjs` → PreToolUse hook 拦掉 Bash(=findings/10)。
   - `bun scenarios/mcp-inject.mjs` → agent 调捏造工具(=findings/10)。
   旧 env-旗标命令(`CCR_AUTO_APPROVE=1 bash inject.sh …`)经兼容映射仍工作。
4. **告知 olive-hawk**:server.mjs/certs/e2e-inject.sh 路径与行为不变(shim),其 E2E 集成零影响。
