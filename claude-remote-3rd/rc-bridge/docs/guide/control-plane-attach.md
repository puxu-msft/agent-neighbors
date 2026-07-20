# Control-plane attach —— 把真 `claude remote-control` attach 到自建控制面

本篇解决:让一个**真** `claude remote-control` 二进制把它的控制面请求(注册 environment、轮询工作队列)打到本地自建的 rc-bridge 引擎上,从而用真二进制驱动整个 Remote Control 特性——而不是现状里用自家 JS broker 假扮环境宿主。这就是 [reports/05](../../reports/05-redirect-feasibility.md) 里被判为 "heavy/avoid" 的 **Route B(冒充控制面本身)**。

它已被 [`exp/rc-control-plane-mitm`](../../../exp/rc-control-plane-mitm/README.md) **实证打通**($0、零真实订阅、零二进制补丁),本篇是其 runbook 的准确转述。

## 结论先行:本地资格门可被伪造凭据整体绕过

Remote Control 有一道**启动期纯本地资格门**(`getBridgeDisabledReason`),它在**发任何网络请求之前**就跑,不过就报 `You must be logged in to use Remote Control`。原先 [reports/02](../../reports/02-registration-and-credentials.md) / [reports/05](../../reports/05-redirect-feasibility.md) 判定这道门「需真实 claude.ai 登录态,fake server 满足不了」——**这个结论是错的,已加 CORRECTION banner 更正**。

实证发现:这道门的**每一项本地检查都只读明文字段、零加密校验**——凭据读取器 `gs()` 把 `.credentials.json` 的 `claudeAiOauth` **原样返回**、只查 `accessToken` 非空;org 信息 `SPs()=bt().oauthAccount` 读 `.claude.json` 明文字段。因此**一份完全伪造的 dummy `claudeAiOauth`**(结构/scope 合规即可)+ 一个 `oauthAccount.organizationUuid` + 一条 workspace-trust 记录,就能过完**整个**本地门。唯一的服务端检查(GrowthBook `tengu_ccr_bridge`)由 MITM recorder 应答。

## 前提

- **把 `api.anthropic.com` 重定向到本地** + 让某进程占用 **443**。这会截获该主机上到 api.anthropic.com 的连接(auth + 遥测 + 控制面),故如何隔离/常驻取决于部署模式(见下)。
- 需要一份 SAN=`api.anthropic.com` 的自签证书,claude 经 `NODE_EXTRA_CA_CERTS` 信任。

## 部署模式(选一)

| 模式 | 重定向 | 占 443 | 隔离/污染 | 适用 |
|---|---|---|---|---|
| **A. 容器(推荐)** | 容器本地 `--add-host api.anthropic.com:127.0.0.1` | 容器内 root 直接绑 443 | **零 host 污染、不影响同伴**;自包含、可复现 | 生产 / 干净复现 |
| **B. host 永久** | 全局 `/etc/hosts` + 常驻 socat 转发 443→8443(systemd) | 特权 socat 转发器 | 全局:本机所有 api.anthropic.com 连接都被吸走 | 把本机长期作为该通路的固定基座 |
| **C. 临时 netns** | ns 内 bind-mount 假 hosts | userns-root 在私有 netns 绑 443 | 进程退出即净、无需 sudo、不动全局 | 快速 PoC / 一次性验证 |

- **A 容器**:最优雅——[`run-container.sh`](../../../exp/rc-control-plane-mitm/run-container.sh)(docker/podman 自适配)或 [`Dockerfile`](../../../exp/rc-control-plane-mitm/Dockerfile) 烘焙镜像。recorder 在容器内绑 443(独立 netns,不需要 socat),真 model channel 经 `host.docker.internal:host-gateway` 到 host 的 caddy。⚠️ 需原生 Linux 运行时(`sudo apt install -y podman`,或 Docker Desktop 打开本 distro 的 WSL integration);状态:已设计、待运行时就绪后 PoC。
- **B host 永久(常驻服务)**:全局 `/etc/hosts` 加 `127.0.0.1 api.anthropic.com`,再装两个 systemd 单元——[`rc-mitm-443.service`](../../../exp/rc-control-plane-mitm/rc-mitm-443.service)(socat 443→8443,特权)+ [`rc-mitm-server.service`](../../../exp/rc-control-plane-mitm/rc-mitm-server.service)(常驻 [`server.mjs`](../../../exp/rc-control-plane-mitm/server.mjs) 控制+数据面 + 推理 relay,监听 8443)。`sudo cp *.service /etc/systemd/system/ && sudo systemctl enable --now rc-mitm-443 rc-mitm-server`。真 rc 客户端按需用 [`launch-claude.sh`](../../../exp/rc-control-plane-mitm/launch-claude.sh)(伪造 config)attach。已 smoke 验证(server + launcher:真 claude rc attach + 连上数据面,$0)。
- **C 临时 netns**:`unshare -rmn --map-root-user`(下节),不改全局、不影响同伴——PoC 首选。

## namespace 隔离方案(模式 C)

用 `unshare -rmn --map-root-user` 建 user+mount+net namespace(ns 内 uid=0),见 [`run-ns.sh`](../../../exp/rc-control-plane-mitm/run-ns.sh):

- **net ns 私有**:绑 `:443`、重定向 `api.anthropic.com` 都不外溢,同伴 Claude 会话完全不受影响;
- **mount ns** 只对本进程树 bind-mount 一份假 `/etc/hosts`(把 `api.anthropic.com → 127.0.0.1`)覆盖真的;
- `ip link set lo up` 起环回;进程退出即蒸发,host 无残留。

## 自签证书 + NODE_EXTRA_CA_CERTS

recorder 在 ns 内绑 `:443`、出示 SAN=`api.anthropic.com` 的自签证书([`certs/cert.pem`](../../../exp/rc-control-plane-mitm/certs/) + `key.pem`)。真 `claude` 通过 `export NODE_EXTRA_CA_CERTS=…/certs/cert.pem` 信任该 CA。

传输层已单独验证过:`curl` 冒充 `api.anthropic.com` 打到 recorder,**信任我方 CA 时 `200` 且完整录到请求;不信任时 `http=000`、TLS 被拒**——证明证书是真在被校验、非盲信。

## RC 本地资格门完整地图(claude 2.1.214,ground-truth accessor 名)

gate 调试串直接暴露全部判据。逐项如下(源:[`exp/rc-control-plane-mitm/README.md`](../../../exp/rc-control-plane-mitm/README.md)):

| 检查 | 函数 | 数据源 | 本地/服务端 | 通过条件(实测) |
|---|---|---|---|---|
| hasOAuthAccessToken | `gs().accessToken` | `.credentials.json` claudeAiOauth | 本地 | `accessToken` 非空(任意串) |
| firstParty | `jl` | provider | 本地 | 非 bedrock/vertex(默认即过) |
| hasClaudeAIInferenceScope | `qHo`→`scopes.includes(jG)` | claudeAiOauth.scopes | 本地 | scope 含 **`user:inference`** |
| isClaudeAISubscriber | `Jur`→`qo` | claudeAiOauth.subscriptionType | 本地 | `subscriptionType` ∈ {**`max`**, `pro`} |
| hasProfileScope | `VHo`→`uR`→`scopes.includes(eDe)` | claudeAiOauth.scopes | 本地 | scope 含 **`user:profile`** |
| org uuid | `SPs().organizationUuid` = `bt().oauthAccount.organizationUuid` | `.claude.json` oauthAccount | 本地 | 任意非空 uuid |
| org policy allow_remote_control | `mzt` | 服务端 | 服务端 | recorder 答(隐式通过) |
| feature-flag 可达 | `N4` | 服务端 GrowthBook | 服务端 | recorder 答 `/api/eval/sdk-*` |
| `tengu_ccr_bridge` rollout | `cB` | 服务端 GrowthBook | 服务端 | recorder 让该 flag `defaultValue:true` |
| workspace trust | `_()` | `.claude.json` projects.\<cwd\> | 本地 | `hasTrustDialogAccepted:true` |

所有**本地**行都只读明文、可整体伪造;**服务端**行由 recorder 应答。

## 需 unset 的 env(本机默认踩坑)

- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` —— 会禁掉 feature-flag 评估 → 须 **unset**,否则 GrowthBook 门过不了;
- `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` —— 须 **unset**,否则 `gs()` 走 api-key 分支不读 claudeAiOauth、且请求不打向 `api.anthropic.com`;
- 脚本里还一并 unset 了 `DISABLE_TELEMETRY` `DISABLE_GROWTHBOOK` `CLAUDE_CODE_OAUTH_TOKEN`。

## 最小 dummy 配方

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

## recorder 需应答的服务端 endpoint

recorder([`recorder.mjs`](../../../exp/rc-control-plane-mitm/recorder.mjs))在 gate 之外只需答两类服务端检查:

- `POST /api/eval/sdk-*`(GrowthBook 远程 feature 评估)→ `{features:{tengu_ccr_bridge:{defaultValue:true}, tengu_bridge_attestation_enforce:{defaultValue:false}}}`;
- `POST /v1/environments/bridge` → `{environment_id, environment_secret}`(下面会看到这一步交给真引擎)。

## 挂 handleRcBridge —— 让真 rc-bridge 引擎接管控制面

recorder 把 RC 控制面 + operator 路由交给**真 rc-bridge 引擎**——它 import [`rc-bridge/api/server.mjs`](../../api/server.mjs) 的 `handleRcBridge` + [`engine/index.mjs`](../../engine/index.mjs) 的 `createEngine`,把每个进来的 `Request` 先喂给引擎;引擎认领的路由(注册、`/work/poll`、ack、operator `/_*`)由真引擎处理,其余(GrowthBook 门、遥测、数据面 stub)留在 recorder。

于是控制面不再是一段死 stub,而是**真的 rc-bridge**:真 `claude` 注册进来的 environment id 由引擎生成、work item 由引擎队列派发。

## 数据面 worker 连接序列

[`probe-fullstack.sh`](../../../exp/rc-control-plane-mitm/probe-fullstack.sh) 预入队一个 work item,真 `claude remote-control` claim 后按 work secret 的 `api_base_url` 拨号数据面。捕获的完整栈序列($0、无报错):

```
POST /v1/environments/bridge                      真 rc-bridge 引擎注册(env id 由引擎生成)
POST /_queue-work                                 operator 入队 sess_fs
GET  …/work/poll → POST …/work/<id>/ack           真 rc claim 工作项
POST /v1/sessions                                 云会话
POST /v1/code/sessions/sess_fs/worker/register    ← 数据面!真 rc 按 work secret 的 api_base_url 拨号
GET  …/worker  ·  GET …/worker/events/stream       worker 状态 + 打开 SSE 入站长连
PUT  …/worker  ·  POST …/worker/heartbeat          进入数据面稳态(idle + 心跳)
```

**关键发现**:真 rc(经 work secret、`use_code_sessions:true`)拨的数据面是 `${api_base_url}/v1/code/sessions/{sid}/worker/*`,与 rc-bridge 自家 orchestrator `--sdk-url` 用的 `/v2/session_ingress/ws/{id}` 是**不同路径**——但 ccr-ingress 的 `transport.mjs` 按 `endsWith` 后缀匹配,两者都命中,故同一份数据面逻辑通吃(详见 [Data plane](data-plane.md))。

## 可跑命令

工作目录 [`exp/rc-control-plane-mitm/`](../../../exp/rc-control-plane-mitm/):

```sh
./run-ns.sh transport     # 传输层验证:curl 冒充 api.anthropic.com → recorder(无 claude、无认证)
./probe-gate.sh           # 伪造凭据 → 真 claude rc 过本地门 → register + poll(SUB / SCOPES 可 env 覆盖)
./probe-fullstack.sh      # 全栈:挂真 rc-bridge 引擎 + 预入队 → 真 worker 连上数据面 + 心跳
```

`probe-gate.sh` 的读法:`wire.jsonl` **空 + 报错** = 某本地门未过(错误串会说是哪一条,据此调整 claim);`wire.jsonl` **有 hit** = 本地门已过,剩下的是服务端门,去塑造 recorder 应答。

## 真回合(inference relay)—— ✅ 已达成

连接天花板之上,dummy-auth 栈已推到**真 billed 回合**:真 `claude 2.1.214` 跑完一次 turn(`assistant "REAL-TURN-OK"`、`result success $0.40`),推理走用户自管 caddy。三个关键点:

- **model channel 鉴权**:真 model 网关(如本机 caddy)对 dummy bearer 会 401。把**真上游 token 塞进伪造 `claudeAiOauth.accessToken`**——gate 不验证 token 内容(只查非空 + 伪造 scopes/subscriptionType 过门),而 worker 推理用它做 bearer → 网关放行。
- **别设 `ANTHROPIC_BASE_URL`**:设自定义 base 会触发 firstParty gate `jl()` 报「only available via api.anthropic.com」。故不设 base-url,推理 `/v1/messages` 自然打向 api.anthropic.com → recorder,由 **recorder relay 到真 model 网关**(容器经 `host.docker.internal`,host 模式直连 `localhost`)。
- **turn 注入**:真 rc 用控制/会话 base(api.anthropic.com→recorder)拨数据面(实测忽略 work secret 的 api_base_url),故数据面 + 控制面同在 recorder;用 ccr-ingress 的 [`protocol.mjs`](../../../ccr-ingress/src/protocol.mjs)(`createPush`/`userTurn`,字节被其 test-selfcheck 钉死)把 `userTurn` 推进 SSE 入站流。

跑法:[`realturn.mjs`](../../../exp/rc-control-plane-mitm/realturn.mjs)(容器模式经 [`run-container.sh`](../../../exp/rc-control-plane-mitm/run-container.sh))。捕获的关键 wire:`/v1/messages ×4`(推理 relay)、`worker/events ×5`(抓 assistant+result)、`sse-push ×1`(注入)。

这与 [reports/02](../../reports/02-registration-and-credentials.md) 的 scope line 一致:**通信 / 框架 / agent 层由我们完整冒充,model channel 是用户自管的独立关注点**——「真推理仍向真账户计费」是按设计、在范围内的正常成本,不是缺口。
