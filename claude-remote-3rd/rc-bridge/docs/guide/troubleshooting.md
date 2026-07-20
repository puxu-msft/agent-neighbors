# Troubleshooting

本篇解决:跑 rc-bridge 与控制面 attach 时最常撞的失败——按「症状 → 原因 → 定位/修复」列出。gate 相关请对照 [Control-plane attach](control-plane-attach.md) 的 gate 地图。

## RC 本地资格门报错 → 缺哪个 claim

**症状**:真 `claude remote-control` 在**发任何网络请求之前**就退,`wire.jsonl` 一行都没有,报 `You must be logged in to use Remote Control` 之类。

**原因**:这道门是启动期**纯本地判定**,读 `.credentials.json` / `.claude.json` 的明文字段(见 gate 地图)。某一项本地检查没过就 abort,`/etc/hosts` 重定向对它零作用。

**定位**:用 [`probe-gate.sh`](../../../exp/rc-control-plane-mitm/probe-gate.sh) —— `wire.jsonl` 空 + 报错 = 本地门未过,**错误串会说是哪一条**。逐条对照配方补:

- `requires a claude.ai subscription` / subscriber 检查 → `claudeAiOauth.subscriptionType` 须 ∈ `{max, pro}`;
- `requires a full-scope login token` → `scopes` 须含 `user:profile`(还需 `user:inference`);
- `Unable to determine your organization` → `.claude.json` `oauthAccount.organizationUuid` 须是任意非空 uuid;
- `Workspace not trusted` → 见下条。

`probe-gate.sh` 支持 `SUB=` / `SCOPES=` env 覆盖来 sweep。

## feature-flag 门过不了(GrowthBook)

**症状**:本地凭据齐了,仍卡在 feature-flag / `not yet enabled for your account`。

**原因**:两种——(1) `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 被设了,它会**禁掉 feature-flag 评估**;(2) recorder 没把 `tengu_ccr_bridge` 答成开。

**修复**:**unset `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`**(以及 `DISABLE_GROWTHBOOK`);确保 recorder 对 `POST /api/eval/sdk-*` 返回 `{features:{tengu_ccr_bridge:{defaultValue:true}}}`(见 [recorder.mjs](../../../exp/rc-control-plane-mitm/recorder.mjs))。

## 请求没打向 api.anthropic.com / 走了 api-key 分支

**症状**:凭据看着对,但 `claude` 不读 `claudeAiOauth`、或请求根本没进 recorder。

**原因**:`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` 任一被设,`gs()` 会走 api-key 分支、请求也不打向 `api.anthropic.com`。

**修复**:三者全部 **unset**(probe 脚本已在 ns 内 unset)。

## TLS 不受信

**症状**:重定向已激活,但 `claude` / `curl` 连 `api.anthropic.com` 报证书错误;不信任 CA 时 `curl` 得 `http=000`。

**原因**:自签证书没被信任。

**修复**:`export NODE_EXTRA_CA_CERTS=…/certs/cert.pem`(SAN 须含 `api.anthropic.com`)。这是**正样本对照**:不信任时 TLS 应当被拒——说明证书在真被校验。数据面用的是 ccr-ingress 侧的证书(SAN=`claude-staging.fedstart.com`),别混。

## `invalid worker_epoch` / 409 epoch mismatch

**症状**:worker 连上后出站 `PUT/POST` 被拒,连接被合成 close code 4090 关掉。

**原因**:`worker_epoch` 是数据面贯穿一切的门——出站带的 epoch 与 server 认定的不符即 409。多半是 `worker/register` 返回的 epoch 没被正确回填,或 stub 数据面给的 epoch 与 spawn env 里的 `CLAUDE_CODE_WORKER_EPOCH` 不一致。

**修复**:让 `worker/register` 返回的 `worker_epoch` 与后续出站一致(recorder 复刻的最小握手把它固定为 `1`);核对 spawn 契约里的 epoch。细节见 [Data plane](data-plane.md) 的握手序列。

## Workspace not trusted

**症状**:bridge init 阶段报 `Workspace not trusted`。

**原因**:本地 workspace-trust 门(`_()`)读 `.claude.json` 的 `projects.<cwd>.hasTrustDialogAccepted`。

**修复**:在隔离 config 的 `.claude.json` 里,给当前 cwd 加 `{"hasTrustDialogAccepted": true}`(见配方)。注意 key 必须是**真正的运行 cwd**。

## approved-host 解析不到(数据面)

**症状**:`scenarios/cli-validate.mjs` / `e2e-joint.mjs` preflight 退出码 2,报 `/etc/hosts missing: 127.0.0.1 claude-staging.fedstart.com`,或 worker 45s 内没 sse-open。

**原因**:worker 的 `--sdk-url` approved host 解析不到本地;或缺证书。

**修复**:`/etc/hosts` 加 `127.0.0.1 claude-staging.fedstart.com`;确保 [`ccr-ingress/certs/cert.pem`](../../../ccr-ingress/certs/) 存在(重生配方见 [`ccr-ingress/E2E-spawn-contract.md`](../../../ccr-ingress/E2E-spawn-contract.md));worker 无 sse-open 多半是 `claude` 没登录或二进制路径不对(用 `RC_CLAUDE` / `CLAUDE_BIN` 指定)。

## 真回合无法鉴权 / 空回复

**症状**:注入 turn 后 worker 调推理失败,或(在隔离 config 下)回合无法鉴权。

**原因**:**dummy auth 做不了真推理**——假 token 被真 API 拒;隔离的临时 `CLAUDE_CONFIG_DIR` 没登录态。这是设计边界,不是 bug。

**修复**:真回合走你自管的 **model channel**(与 dummy auth 互斥);隔离跑时先 seed `~/.claude/.credentials.json`。model channel 是用户自管的独立关注点,详见 [reports/02](../../reports/02-registration-and-credentials.md) 的 scope line 与 [Control-plane attach](control-plane-attach.md) 的「真回合的边界」。
