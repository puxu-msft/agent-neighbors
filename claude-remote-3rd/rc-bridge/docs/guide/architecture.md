# Architecture

本篇解决:用最小篇幅建立 rc-bridge 的整体心智模型——两个平面、`CCR ⊂ RC`、engine/api/broker 三层、一个 session 的生命周期。权威细节在 [reports/01](../../reports/01-architecture.md),本篇只给「用的时候够用」的骨架并深链过去。

## 两个平面(control / data)

Remote Control 只发 **outbound HTTPS**,拆成两个独立平面(详见 [reports/01 §The two planes](../../reports/01-architecture.md)):

- **控制面(control plane)**——真 `claude` 打向 `api.anthropic.com`:注册 environment(`POST /v1/environments/bridge`)、轮询工作队列(`GET …/work/poll`,~2s)、创建云会话(`POST /v1/sessions`)。它决定「派哪个 session、数据面在哪」。
- **数据面(data plane)**——每个 session 一条,base 由控制面下发的 **work secret** 指定(`{version:1, session_ingress_token, api_base_url}`)。worker 在 `${api_base_url}/v1/code/sessions/{sid}/worker/*` 上开 SSE 入站 + POST 出站,真正跑 agent loop。

关键推论:**work secret 让控制面服务端选定数据面 host**。一旦你**就是**控制面,就能把 `api_base_url` 指向自己——client 会照办连过来。这正是自建整套 bridge 的杠杆点。

## CCR ⊂ RC

驱动一个真 worker **只需要数据面**(ccr-ingress 成员,ADR-016):自己 spawn worker、用 `--sdk-url` 把它指向你的 fake ingress 即可,**完全跳过控制面**——不打补丁、不 MITM `api.anthropic.com`。这是 [reports/05](../../reports/05-redirect-feasibility.md) 的 Route 0,已被 ccr-ingress 实证(L1 连接 + L2 注入驱动真回合)。

冒充**整个 Remote Control 特性**(注册表 + 工作队列 + claude.ai/code 远程 client)才需要在数据面之上再加这层 `rc-bridge` 控制面。所以:**CCR ⊂ RC**——数据面是内核,rc-bridge 是套在其上的控制面。

两种玩法对应两条 attach 路径:

- **自家 broker 当环境宿主**(getting-started 的 L2/L3/L4):我们的 JS orchestrator 假扮 `claude remote-control`,注册进**我们自己的**控制面、轮询、spawn worker 走 `--sdk-url` 侧门进数据面。不碰 `api.anthropic.com`。
- **真 `claude remote-control` attach**([Control-plane attach](control-plane-attach.md)):把真二进制的控制面请求 MITM 到本地 rc-bridge 引擎。需要重定向 `api.anthropic.com` + 过 RC 本地资格门。

## engine / api / broker 三层

rc-bridge 是数据面之上的三层(详见 [`README`](../../README.md) §Layout):

- **[`engine/`](../../engine/)** —— 纯机制、无 HTTP:lease-reclaim 工作队列(可插拔后端:内存默认、`RC_REDIS_URL` opt-in Redis 跨进程共享,ADR-024)、文件落盘的持久化 state、work-secret / spawn-fields 构造器。
- **[`api/`](../../api/)** —— 引擎之上的 RC 原生控制面 + operator API + HTTP server。用 [`api/bin.mjs`](../../api/bin.mjs) 独立跑,或把它导出的 `handleRcBridge(request, ctx)` co-mount 进另一个 server([`api/server.mjs`](../../api/server.mjs))。dispatch 顺序是 operator → control → 404。
- **[`broker/`](../../broker/)** —— orchestrator:注册 environment、带 lease 心跳轮询引擎队列、按 work item 经 ccr-ingress spawn 契约 spawn 真 worker。spawn 契约从 [`../ccr-ingress/src/spawn.mjs`](../../../ccr-ingress/src/spawn.mjs) 引入——唯一权威源、零重复。[`broker/drive.mjs`](../../broker/drive.mjs) 是 operator CLI。

`handleRcBridge` 是把「真 rc-bridge 引擎」挂进任意 server 的接缝:控制面 MITM 的 recorder 正是靠它,让真 `claude` 打来的注册/轮询请求由真引擎处理(见 [Control-plane attach](control-plane-attach.md))。

## 一个 session 的生命周期

按 [reports/01 §Session lifecycle](../../reports/01-architecture.md):

1. **资格门**(`getBridgeDisabledReason`)——启动期纯本地判定,首个失败即 abort(细节见 [Control-plane attach](control-plane-attach.md) 的 gate 地图)。
2. **注册 environment** → `{environment_id, environment_secret}`。
3. **轮询循环**——`GET …/work/poll`,未满载 ~2s、满载 heartbeat/长睡。一个 work item = 「spawn/attach 一个 session」。
4. **每个 work item** —— 解 work secret 拿 `session_ingress_token` + `api_base_url`,ack,spawn 一个开自己数据面传输的子 session。轮询循环与 session 传输是**两条独立连接**。
5. **运行** —— 入站 `user`/control 事件驱动 agent loop;出站 `assistant`/`stream_event`/`result` + `PUT /worker` 状态回流。
6. **拆除** —— `result` → `worker_status:"idle"` → `work/{id}/stop` → session archive。网络不可达 > 10 分钟,轮询循环放弃退出。

完整 endpoint map、invocation modes(server / interactive / in-session toggle)、Teleport 对比、与 Managed Agents 的关系,见 [reports/01](../../reports/01-architecture.md)。
