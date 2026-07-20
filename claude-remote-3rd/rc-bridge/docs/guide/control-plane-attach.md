# Control-plane attach —— 把真 `claude remote-control` attach 到自建控制面

本篇解决:让一个**真** `claude remote-control` 二进制把它的控制面请求(注册 environment、轮询工作队列)打到本地自建的 rc-bridge 引擎上,从而用真二进制驱动整个 Remote Control 特性——而不是现状里用自家 JS broker 假扮环境宿主。这就是 [reports/05](../../reports/05-redirect-feasibility.md) 里被判为 "heavy/avoid" 的 **Route B(冒充控制面本身)**。

它已被 [`exp/rc-control-plane-mitm`](../../../exp/rc-control-plane-mitm/README.md) **实证打通**($0、零真实订阅、零二进制补丁),本篇是其 runbook 的准确转述。

## 结论先行:本地资格门可被伪造凭据整体绕过

Remote Control 有一道**启动期纯本地资格门**(`getBridgeDisabledReason`),它在**发任何网络请求之前**就跑,不过就报 `You must be logged in to use Remote Control`。原先 [reports/02](../../reports/02-registration-and-credentials.md) / [reports/05](../../reports/05-redirect-feasibility.md) 判定这道门「需真实 claude.ai 登录态,fake server 满足不了」——**这个结论是错的,已加 CORRECTION banner 更正**。

实证发现:这道门的**每一项本地检查都只读明文字段、零加密校验**——凭据读取器 `gs()` 把 `.credentials.json` 的 `claudeAiOauth` **原样返回**、只查 `accessToken` 非空;org 信息 `SPs()=bt().oauthAccount` 读 `.claude.json` 明文字段。因此**一份完全伪造的 dummy `claudeAiOauth`**(结构/scope 合规即可)+ 一个 `oauthAccount.organizationUuid` + 一条 workspace-trust 记录,就能过完**整个**本地门。唯一的服务端检查(GrowthBook `tengu_ccr_bridge`)由 MITM recorder 应答。

## 前提

- **允许把 `api.anthropic.com` 重定向到本地**(用户已长期授权)。注意这会同时截获 auth + inference,比数据面侧门(Route 0)更重、更需谨慎——仅在确实要冒充**控制面本身**时才用。
- 本 PoC 用 **namespace 隔离**该重定向:**不改全局 `/etc/hosts`、无需真 sudo、不影响同伴会话**。

## namespace 隔离方案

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

## 真回合的边界(务必读)

**dummy auth 只证到「连接天花板」,做不了真推理**:

- dummy token 会被真 API 拒,无法做真推理;本机真 model channel(`localhost:4141`)在 net-隔离 ns 内不可达。
- 真回合要么走**真 model channel**(与 dummy auth 互斥),要么在 recorder 里 fake `/v1/messages` 流式(需实现 Anthropic SSE 格式)——留作后续。

这与 [reports/02](../../reports/02-registration-and-credentials.md) 的 scope line 一致:**通信 / 框架 / agent 层已证,model channel 是用户自管的独立关注点、单独 pluggable**。「真推理仍向真账户计费」是**按设计、在范围外**,不是第三方实现的缺口。
