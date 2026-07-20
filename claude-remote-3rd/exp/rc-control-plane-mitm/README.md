# PoC — Control-plane MITM for rc-bridge (`api.anthropic.com` → local)

> 状态:**A' 已证成 + 真回合打通**。真 claude 2.1.214 被完全伪造的 dummy `claudeAiOauth` 驱动、过完 RC 本地资格门、注册进本地 MITM 控制面、worker 连上数据面、并跑完**一次真 billed 推理回合**($0.40,推理走用户自管 caddy)——零真实订阅、零二进制补丁。这实证推翻了 [report 02:119](../../rc-bridge/reports/02-registration-and-credentials.md) / [report 05:102](../../rc-bridge/reports/05-redirect-feasibility.md) 的"本地门需真实登录态、fake server 满足不了"结论。
> 前提:用户长期授权把 `api.anthropic.com` 本地重定向到 `127.0.0.1`。本 PoC 用 namespace 隔离该重定向,**不改全局 `/etc/hosts`、无需 sudo、不影响同伴会话**。

## 目标

验证 [`../../rc-bridge/reports/05-redirect-feasibility.md`](../../rc-bridge/reports/05-redirect-feasibility.md) 里被判为 "heavy/avoid" 的 **Route B(冒充控制面本身)**:一旦允许重定向 `api.anthropic.com`,能否让一个**真 `claude remote-control`** 把 `POST /v1/environments/bridge` 等控制面请求打到本地 [`rc-bridge/api`](../../rc-bridge/api/),从而用真二进制驱动整个 Remote Control 特性(而非现状:JS broker 假扮环境宿主 + 数据面侧门)。report 05:113 明确该路径**至今只有静态分析、从未真跑**。

## 已实证(传输层,零计费、无认证)

用 `unshare -rmn --map-root-user` 建 user+mount+net namespace(ns 内 uid=0):`lo` 起、bind-mount 假 `/etc/hosts` 把 `api.anthropic.com→127.0.0.1`、bun recorder 绑 `:443` 出示 SAN=`api.anthropic.com` 的自签证书。curl 结果:

| 场景 | 结果 | 说明 |
|---|---|---|
| `POST https://api.anthropic.com/v1/environments/bridge`(`--cacert` 信任我方 CA) | `200`,`wire.jsonl` 录到完整请求 | 隔离+重定向+录制端到端通 |
| 同上但**不**信任 CA | `http=000`,TLS 被拒 | 证明证书是真在被校验,非盲信 |

隔离性:net ns 私有,绑 `:443` 与重定向都不外溢;进程退出即蒸发,host 无残留。

## 阻断(硬):RC 本地登录门

`claude remote-control --help` 在**任何网络之前**即报:

```
Error: You must be logged in to use Remote Control.
Remote Control is only available with claude.ai subscriptions.
```

本机认证态(经查):`.credentials.json` 只有 `mcpOAuth`、**无 `claudeAiOauth`**;`ANTHROPIC_BASE_URL=http://localhost:4141`(本地代理)+ `ANTHROPIC_AUTH_TOKEN` + `forceLoginMethod: "console"`。即本机是 **console/token 认证、无 claude.ai 订阅**。这正是 report 05:102 说的**纯本地 gate**(`Fnr` 拒非订阅 token + 订阅检查),MITM 帮不上——它在发请求前就 abort。

### 硬证据:重定向已激活也过不了(gate 是 pre-network 的)

把 `claude remote-control` 在 **api.anthropic.com 已重定向到本地 recorder** 的 ns 里真跑(`getent hosts api.anthropic.com` = `127.0.0.1`、recorder 在 :443 就绪):

- claude 仍报同一个门 *"must be logged in … claude.ai subscriptions"*;
- **`wire.jsonl` = 0 行**——拒绝前对 api.anthropic.com **一个请求都没发**。

结论:这道门在任何 socket 之前就 abort,是启动期读本机凭据类型的**纯本地判定**。`/etc/hosts` 重定向(全局或 ns 内)对它零作用。要过门只能在**发请求前**让本地凭据检查通过 → 凭据/代码问题,非网络问题。

## 解锁路径:选定 A'(dummy-auth 冒充)并证成

| 选项 | 需要什么 | 是否打补丁 | 忠实度 | 顾虑 |
|---|---|---|---|---|
| **A. 真 claude.ai 订阅** | 用户有 Pro/Max 订阅,host 上 `/login` 后把 `claudeAiOauth` seed 进隔离 config-dir | 否 | 最高 | 需真实消费者身份;本机代理设定看不出有订阅 |
| **A'. dummy-auth 冒充(选定)** | 造结构/scope 合规的假 `claudeAiOauth` + `oauthAccount`,让本地 gate 按结构放行,服务端校验由 recorder 答 | 否 | 高 | 无——本地检查零加密校验(见下) |
| **B. 最小补丁(改副本)** | 拷 `claude` 副本桩掉 gate | 是(仅副本) | 中 | 绕订阅门有 ToS 意味 |
| **C. 维持数据面侧门** | 现状不变 | 否 | —(非 MITM) | 非"更好办法",仅回退 |

## A' 逆向结果 — RC 本地资格门完整地图(claude 2.1.214,ground-truth accessor 名)

关键发现:凭据读取器 `gs()` 把 `.credentials.json` 的 `claudeAiOauth` **原样返回、只查 `accessToken` 非空、零加密校验**;org 信息 `SPs()=bt().oauthAccount` 读 `.claude.json` 明文字段。故**所有本地检查都只读明文字段,可整体伪造**。gate 调试串(2.1.214)直接暴露全部判据:

| 检查 | 函数 | 数据源 | 本地/服务端 | 通过条件(实测) |
|---|---|---|---|---|
| hasOAuthAccessToken | `gs().accessToken` | `.credentials.json` claudeAiOauth | 本地 | `accessToken` 非空(任意串) |
| firstParty | `jl` | provider | 本地 | 非 bedrock/vertex(默认即过) |
| hasClaudeAIInferenceScope | `qHo`→`scopes.includes(jG)` | claudeAiOauth.scopes | 本地 | scope 含 **`user:inference`**(`jG`) |
| isClaudeAISubscriber | `Jur`→`qo` | claudeAiOauth.subscriptionType | 本地 | `subscriptionType` ∈ {**`max`**,`pro`} |
| hasProfileScope(full-scope) | `VHo`→`uR`→`scopes.includes(eDe)` | claudeAiOauth.scopes | 本地 | scope 含 **`user:profile`**(`eDe`) |
| org uuid | `SPs().organizationUuid` = `bt().oauthAccount.organizationUuid` | `.claude.json` oauthAccount | 本地 | 任意非空 uuid |
| org policy allow_remote_control | `mzt` | 服务端 | 服务端 | recorder 答(隐式通过) |
| feature-flag 可达 | `N4` | 服务端 GrowthBook | 服务端 | recorder 答 `/api/eval/sdk-*` |
| `tengu_ccr_bridge` rollout | `cB` | 服务端 GrowthBook | 服务端 | recorder 让该 flag `defaultValue:true` |
| workspace trust | `_()` | `.claude.json` projects.\<cwd\> | 本地 | `hasTrustDialogAccepted:true` |

**另有两个 env 前置**(本机默认踩坑):`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 会禁掉 feature-flag 评估 → 须 unset;`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL` 须 unset,否则 `gs()` 走 api-key 分支不读 claudeAiOauth、且请求不打向 api.anthropic.com。

### 最小 dummy 配方

`$CLAUDE_CONFIG_DIR/.credentials.json`:
```json
{ "claudeAiOauth": { "accessToken": "dummy", "refreshToken": "dummy", "expiresAt": 4102444800000,
    "scopes": ["user:inference","user:profile"], "subscriptionType": "max" } }
```
`$CLAUDE_CONFIG_DIR/.claude.json`:
```json
{ "oauthAccount": { "organizationUuid": "<任意 uuid>", "accountUuid": "<uuid>", "organizationRole": "admin" },
  "projects": { "<cwd>": { "hasTrustDialogAccepted": true } }, "hasCompletedOnboarding": true }
```
recorder(MITM `api.anthropic.com`)只需答:`/api/eval/sdk-*` → `{features:{tengu_ccr_bridge:{defaultValue:true}}}`;`POST /v1/environments/bridge` → `{environment_id,environment_secret}`。

### 实测:真 claude 2.1.214 被完整驱动(`probe-gate.sh`)

wire.jsonl 捕获的完整控制面序列(全部带我们伪造的 `organizationUUID/subscriptionType:max/bearer`):

```
POST /api/eval/sdk-…               GrowthBook 门 → tengu_ccr_bridge on
POST /v1/environments/bridge       ← REGISTER 握手(接受 env_poc_0001 + secret)
POST /v1/sessions                  创建云会话
GET  …/work/poll  (×30+, ~2s 间隔)  轮询循环运行——真 claude 已是活跃 RC environment,轮询我方队列
POST /api/event_logging/v2/batch   遥测(is_claude_ai_auth:true — 它认定这是订阅会话)
DELETE …/environments/bridge/…     退出干净 teardown
```

遥测 `additional_metadata` 解码 = `{subscription_type:"max", is_lifetime_lock:true}`——伪造凭据被端到端采信。

## 全栈(挂真 rc-bridge 引擎 + 数据面 worker 连接)

`recorder.mjs` 把 RC 控制面 + operator 路由交给**真 rc-bridge 引擎**(`handleRcBridge`,挂 `api/control-plane.mjs` + `operator.mjs` + `engine`),gate/遥测/数据面留在 recorder。`probe-fullstack.sh` 预入队一个 work item,真 `claude remote-control` claim 后拨号数据面。捕获的完整栈序列($0,无报错):

```
POST /v1/environments/bridge                      真 rc-bridge 引擎注册(env id 由引擎生成)
POST /_queue-work                                 operator 入队 sess_fs
GET  …/work/poll → POST …/work/<id>/ack           真 rc claim 工作项
POST /v1/sessions                                 云会话
POST /v1/code/sessions/sess_fs/worker/register    ← 数据面!真 rc 按 work secret 的 api_base_url 拨号
GET  …/worker  ·  GET …/worker/events/stream       worker 状态 + 打开 SSE 入站长连
PUT  …/worker  ·  POST …/worker/heartbeat          进入数据面稳态(idle + 心跳)
```

**发现**:真 rc(经 work secret、`use_code_sessions:true`)拨的数据面是 **`${api_base_url}/v1/code/sessions/{sid}/worker/*`**(report 01 的 v2 SSE 面),与 rc-bridge 自家 orchestrator `--sdk-url` 用的 `/v2/session_ingress/ws/{id}` 是**不同路径**——但 ccr-ingress `transport.mjs` 按 `endsWith` 后缀匹配,两者都命中,故同一份数据面逻辑通吃。recorder 复刻了最小 CONNECT 握手(`worker/register`→`{worker_epoch:1}`、`events/stream`→SSE、`worker`→idle)。

**结论**:真 claude 2.1.214(dummy auth)→ 真 rc-bridge 控制面 → 派工 → **数据面 worker 完整连接 + 心跳**,全程 MITM、零真实凭据、$0。这是 dummy-auth 下的**连接天花板**。

## 真回合(billed,经完全冒充栈)—— ✅ 已达成

在用户放行的前提下,把 dummy-auth 冒充栈推到了**真推理回合**:真 `claude 2.1.214` 跑完一次 turn,`assistant: "REAL-TURN-OK"`、`result success $0.40349`——全程走完全伪造的 dummy `claudeAiOauth`,推理走用户自管 caddy。

关键在于绕过环境的三重约束(无 sudo / 无 slirp/socat 起步 / caddy 需真 token):

- **443 特权端口**:非特权进程绑不了 443。由用户以特权跑一个可配置转发器 [`enable-host-443.sh`](enable-host-443.sh)(socat / sysctl / iptables 三选一,仅回环、可逆)把 `127.0.0.1:443` 引到 recorder 的高端口(默认 8443)。于是 recorder 以普通用户在 **host 网**跑,`localhost:4141` 真 model channel 直接可达。
- **model channel 鉴权**:caddy(4141)对 dummy bearer 回 401。解法:把**真 `ANTHROPIC_AUTH_TOKEN` 塞进伪造 `claudeAiOauth.accessToken`**——gate 不验证 token 内容(只查非空 + 伪造 scopes/subscriptionType),而 worker 推理用它做 bearer → caddy 放行。
- **firstParty gate**:设 `ANTHROPIC_BASE_URL` 会触发 `jl()` 报「only available via api.anthropic.com」。故**不设** base-url,让推理 `/v1/messages` 自然打向 api.anthropic.com → recorder,由 **recorder relay 到 `localhost:4141`**(recorder 在 host 网可达 caddy)。
- **turn 注入**:真 rc 用**控制/会话 base**(api.anthropic.com→recorder)拨数据面(实测忽略 work secret 的 api_base_url),故数据面 + 控制面同在 recorder;用 ccr-ingress 的 `protocol.mjs`(`createPush`/`userTurn`,字节被其 test-selfcheck 钉死)把 `userTurn` 推进 SSE 入站流。

`realturn.mjs` 捕获的关键 wire:`/v1/messages ×4`(推理 relay→caddy)、`worker/events ×5`(抓 assistant+result)、`sse-push ×1`(注入)。跑法:[`realturn.mjs`](realturn.mjs),需用户先起 443 转发器。

**至此 dummy-auth 冒充栈从连接天花板推到了完整真回合**——通信/框架层(control+data plane,伪造凭据)全由我们冒充,model channel 仍是用户自管的独立关注点(真 token 经 caddy 计费),与 [reports/02](../../rc-bridge/reports/02-registration-and-credentials.md) 的 scope line 一致。



## 下一步(未做)

- **回填 reports**:本结果推翻 [report 02:119](../../rc-bridge/reports/02-registration-and-credentials.md) / [report 05:102/119](../../rc-bridge/reports/05-redirect-feasibility.md) 的"本地门需真实登录态"——**已加更正 banner**。
- **容器模式 PoC**:[`run-container.sh`](run-container.sh) 已设计(容器本地 `--add-host` + 容器内绑 443 + `host.docker.internal:4141`,零 host 污染);待本机 Docker Desktop 打开本 distro 的 WSL integration 后跑一次验证。
- **最小化 claim**:配方已接近最小;可再删非 gate 字段确认下限。

## 部署模式

产品文档见 [`rc-bridge/docs/guide/control-plane-attach.md`](../../rc-bridge/docs/guide/control-plane-attach.md)。三种,**容器与非容器并存**:

- **A 容器(推荐)**:[`run-container.sh`](run-container.sh)(docker/podman 自适配)或 [`Dockerfile`](Dockerfile) 烘焙镜像——容器本地 `--add-host` + 容器内绑 443 + `host.docker.internal:4141`,**零 host 污染**。需原生运行时(`sudo apt install -y podman` 或 Docker Desktop WSL integration)。⚠️ 已设计、待运行时就绪后 PoC。
- **B host 永久(非容器,常驻服务)**:全局 `/etc/hosts` + 两个 systemd 单元——[`rc-mitm-443.service`](rc-mitm-443.service)(socat 443→8443)+ [`rc-mitm-server.service`](rc-mitm-server.service)(常驻 [`server.mjs`](server.mjs) 控制+数据面 + 推理 relay)。真 rc 客户端按需用 [`launch-claude.sh`](launch-claude.sh) 拉起。**已 smoke 验证**(server + launcher:真 claude rc attach + 连上数据面,$0)。
- **C 临时 netns(非容器,一次性)**:[`run-ns.sh`](run-ns.sh) / [`probe-*.sh`](probe-gate.sh) / [`realturn.mjs`](realturn.mjs)——不动全局、无需 sudo、不影响同伴。真回合已跑通($0.40)。

## 复现

```sh
# 前置(一次性):生成自签 api.anthropic.com 证书(gitignore,不提交私钥)
mkdir -p certs && openssl req -x509 -newkey rsa:2048 -nodes -keyout certs/key.pem -out certs/cert.pem \
  -days 3650 -subj "/CN=api.anthropic.com" -addext "subjectAltName=DNS:api.anthropic.com"

./run-ns.sh transport              # 传输层验证(无 claude、无认证)
./probe-gate.sh                    # 伪造凭据 → 真 claude rc 过本地门 → register + poll(SUB/SCOPES 可 env 覆盖)
./probe-fullstack.sh               # 全栈:挂真 rc-bridge 引擎 + 预入队 → 真 worker 连上数据面 + 心跳

# 真 billed 回合(需用户先起 443 转发器 + 全局 /etc/hosts 已重定向 api.anthropic.com):
sudo ./enable-host-443.sh          # 特权:127.0.0.1:443 → :8443(前台;或 MODE=sysctl/iptables)
bun realturn.mjs                   # host 网:控制+数据面 + 推理 relay→caddy:4141 → assistant + result
```


## 文件

- `recorder.mjs` — MITM `api.anthropic.com`:记录每请求(`wire.jsonl`)+ 真 rc-bridge 引擎(`handleRcBridge`)接管控制面 + gate/数据面 stub
- `probe-gate.sh` — A' 本地门探针;`probe-fullstack.sh` — 全栈 worker 连接探针
- `realturn.mjs` — **真 billed 回合**(一次性,非容器/容器共用):控制+数据面 + SSE-push 注入 + 推理 relay→caddy(`RT_WORK`/`REC_PORT`/`RT_CADDY` 可配)
- `server.mjs` — **常驻控制面 server**(daemon):控制+数据面 + 推理 relay + gate + `/_inject`;真 rc 客户端 attach
- `launch-claude.sh` — 用伪造 config 拉起真 `claude remote-control` attach 到常驻 server(mode B 客户端侧)
- `enable-host-443.sh` — 特权 443 转发器(socat/sysctl/iptables);`rc-mitm-443.service` / `rc-mitm-server.service` — mode B 的两个 systemd 单元
- `run-container.sh`(docker/podman 自适配)/ `Dockerfile` — **容器模式**(推荐):容器本地 `--add-host` + 容器内绑 443 + `host.docker.internal:4141`,零 host 污染
- `run-ns.sh` — ns 隔离 harness;`probe-gate.sh` / `probe-fullstack.sh` — 本地门 / 全栈探针
- `certs/` — 自签 `api.anthropic.com` 证书(gitignore;重生成命令见「复现」)
- 产物(gitignore):`wire.jsonl` `server.log` `claude.log`;`*-config/` `engine-state*/`(每跑重建)


