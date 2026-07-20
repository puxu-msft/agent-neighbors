# Data plane —— worker 真正连入的数据面(ccr-ingress)

本篇解决:讲清 worker 连入的**数据面**长什么样——两条不同的 `/worker/*` 路径为何能被同一份逻辑通吃、连接握手序列、以及三种别混淆的心跳。数据面本身是同级的 ccr-ingress 成员(ADR-016);完整逆向见 [reports/03](../../reports/03-transport.md),本篇给用的时候够用的部分。

## 数据面是什么

控制面下发的 **work secret**(`{version:1, session_ingress_token, api_base_url}`)里带了数据面 base。worker 在 `${api_base_url}/v1/code/sessions/{sid}` 之下开自己的传输:**SSE 入站**(server→CLI)+ **HTTP POST 出站**(CLI→server)。这是一对**两条独立连接**,不是一条双工 socket;控制面的轮询循环与它互不相干。

（事件名带 `ws`(如 `tengu_bridge_repl_ws_connected`)是历史遗留:live 的 v2/CCR 路径是 SSE + POST,不存在真的 WS 帧层。详见 [reports/01 §Why the events say "ws"](../../reports/01-architecture.md)。）

## 两条路径,一份逻辑(endsWith 后缀通吃)

拨号数据面的来源有两个,路径前缀不同:

- **rc-bridge 自家 orchestrator**(Route 0,`--sdk-url` 侧门)—— worker 被 spawn 时 `--sdk-url wss://<approved-host>:<port>/v2/session_ingress/ws/<session>`,走 `/v2/session_ingress/ws/{id}`;
- **真 `claude remote-control`**(经 work secret、`use_code_sessions:true`)—— 拨 `${api_base_url}/v1/code/sessions/{sid}/worker/*`。

两者路径不同,但 ccr-ingress 的 [`src/transport.mjs`](../../../ccr-ingress/src/transport.mjs) 按 **`endsWith` 后缀匹配** `/worker/register`、`/worker/events/stream`、`/worker` 等,**两条路径都命中**,故同一份数据面逻辑通吃。这是控制面 MITM 全栈探针的关键发现(见 [Control-plane attach](control-plane-attach.md))。

## 连接握手序列

worker 连上时的最小 CONNECT 握手(recorder 复刻的、也是真 worker 实跑的):

```
POST …/worker/register          → { worker_epoch }          worker 握手,拿到 epoch
GET  …/worker                   → { worker_status, worker_epoch, … }   状态 restore(initialize 时,404-tolerant)
GET  …/worker/events/stream     → SSE                        打开入站长连(resume by sequence_num)
PUT  …/worker                   → {}                         回报 worker 状态(idle)
POST …/worker/heartbeat         → {}                         数据面心跳(~20s)
```

`worker_epoch` 是**贯穿一切的门**:出站 `PUT/POST` 都带 `worker_epoch`,server 返 **409 epoch mismatch** 即触发 `onEpochMismatch` → 关连接(合成 close code 4090)让控制面轮询循环恢复。register POST 在某些 build(2.1.191)会被跳过,故 cli-validate 把它记录但不强制要求。

出站的其余 endpoint:`POST …/worker/events`(durable 客户端事件,批 ≤100)、`…/worker/internal-events`、`…/worker/events/delivery`(delivery ack)。方向与 payload 目录见 [reports/03](../../reports/03-transport.md) 与 [reports/04](../../reports/04-message-protocol.md)。

## 入站 SSE 的 resume

入站 `GET …/worker/events/stream` 支持**按 sequence number 断线重连**:query `from_sequence_num=<n>` **和** header `Last-Event-ID: <n>` 两路都给;每帧 `id` = 整数 seq,client 用 `seenSequenceNums` Set 去重、`lastSequenceNum` 单调推进。**liveness 超时 45s**——45 秒无帧即 abort + 重连;永久状态 `{401,403,404}` 直接关、不重试。漏掉的消息由服务端按 seq 重放。

## 三种心跳(别混)

| 心跳 | 平面 | 节奏 | 载体 |
|---|---|---|---|
| 轮询循环 heartbeat mode | 控制面,满载时 | `non_exclusive_heartbeat_interval_ms`(默认 **0 = 关**) | `POST …/work/{wid}/heartbeat` |
| CCRClient 传输心跳 | 数据面 | `20000` ms(±jitter) | `POST …/worker/heartbeat {session_id, worker_epoch}` |
| Activity keepalive | 数据面,gated | `30000` ms,仅当 `CLAUDE_CODE_REMOTE_SEND_KEEPALIVES` 为真 | 入队 `{type:"keep_alive"}` 事件 |

（注意 rc-bridge orchestrator 自己还有一个**控制面 lease 心跳**——`POST …/work/{id}/heartbeat`,默认 10s、须短于引擎 lease/reclaim 窗口——那是 orchestrator 保住 work 租约用的,和上表数据面心跳是两码事。）

## 与 spawn 契约的关系

worker 的 argv/env(`--sdk-url`、`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`、`CLAUDE_CODE_USE_CCR_V2=1`、`CLAUDE_CODE_SESSION_ACCESS_TOKEN`、`NODE_EXTRA_CA_CERTS` 等)由 ccr-ingress 的 [`src/spawn.mjs`](../../../ccr-ingress/src/spawn.mjs) 唯一定义,rc-bridge orchestrator 直接引入。想逐字节核对这份契约,跑 `bun scenarios/spawn-contract.mjs`(见 [Getting started](getting-started.md) L1)。approved-host 的 `--sdk-url` 允许清单 + TLS 旁路细节见 [reports/05 §Route 0](../../reports/05-redirect-feasibility.md)。
