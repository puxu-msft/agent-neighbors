# E2E spawn 契约 spec —— 3rd RC orchestrator ↔ 3rd CCR 数据面的接缝

> ✅ **状态(2026-06-25):E2E 已闭环。** 控制面(olive-hawk)+ 数据面(本 exp)联合驱动了真 worker 真回合 (`result: E2E-OK`,token 由控制面指定,推理走真账号域外)。本页仍是**权威接缝契约**(olive-hawk 的 `e2e-joint.sh` 据此复现);重构后数据面入口逐字稳定(`server.mjs` shim、`certs/`、`e2e-inject.sh` 行为不变)。

> 用途:olive-hawk 的 RC 控制面 orchestrator(poll→spawn)对着这页写 glue,即可把真 `claude` worker 接到本 exp 的数据面 ingress(server.mjs)。本页是**接缝契约**(精确 argv+env+TLS 前置),逆自 `~/refs/claude-code-2.1.181/app.pretty.js` L319539/L319988 + 本 exp L1/L2 实证(findings/01–02)。

## 两半分工

| 半 | 谁 | 内容 |
|---|---|---|
| 控制面 | olive-hawk（claude-remote-3rd/rc-bridge） | `/v1/environments`+`/work/poll`+`/v1/sessions` server + orchestrator glue（poll→spawn） |
| 数据面 | 本 exp（claude-remote-3rd/ccr-ingress） | `server.mjs` ingress（worker 全部路径）+ TLS 旁路（approved-host + 自签 CA）+ 本 spec |

worker **只连数据面**（`--sdk-url`）；控制面是 orchestrator↔RC-server 内部，**worker 不碰**。

## 联调具体值(给 orchestrator 直接用)

| 项 | 值 |
|---|---|
| **approved-host** | `claude-staging.fedstart.com`（∈ `gHf` 白名单;FedStart 端点,不会撞真实用量） |
| **数据面端口 `<DATA_PORT>`** | `8788`（`CCR_TLS=1 CCR_PORT=8788 bun claude-remote-3rd/ccr-ingress/server.mjs`） |
| **`sdkUrl`** | `wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/<sessionId>` |
| **自签 CA(`NODE_EXTRA_CA_CERTS`)** | `/home/xp/src/neighbors/claude-remote-3rd/ccr-ingress/certs/cert.pem`（SAN = 上 host) |
| **`/etc/hosts` 条目** | `127.0.0.1   claude-staging.fedstart.com`（已由用户**永久加入**,不再临时还原） |
| **注入端点 `/__inject`** | `POST https://claude-staging.fedstart.com:8788/__inject`,body = 一条 stream-json 消息(见下) |

> 三者(worker / orchestrator / ingress)联调时**同机**跑,故 CA 路径 + hosts 共享可达。

### `/__inject` body 形状(orchestrator spawn 后注入 user turn 用)
```jsonc
// body = 内层 stream-json 消息(server 会包成 client_event SSE 帧推给已连 worker)
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"<prompt>"}]}}
```
curl 例:`curl -s --cacert <CA> --resolve claude-staging.fedstart.com:8788:127.0.0.1 -X POST https://claude-staging.fedstart.com:8788/__inject --data-binary @msg.json`

⚠️ **注入时机**:`/__inject` 推给**当时已连的** SSE worker。orchestrator 须**等 worker SSE 连上再注入**(否则丢)。就绪信号:我 ingress 的 `findings/wire-log.jsonl` 出现 `"dir":"sse-open"`。建议:orchestrator spawn 后,我提供一个 `e2e-inject.sh`(轮询 sse-open→注入),orchestrator 调它即可——见下「验证顺序」。


## orchestrator spawn 契约(逐字,L319539)

```
claude --print \
  --sdk-url   wss://<APPROVED_HOST>:<DATA_PORT>/v2/session_ingress/ws/<SESSION_ID> \
  --session-id <SESSION_ID> \
  --input-format stream-json --output-format stream-json --replay-user-messages
```
env:
```
CLAUDE_CODE_ENVIRONMENT_KIND=bridge
CLAUDE_CODE_USE_CCR_V2=1
CLAUDE_CODE_WORKER_EPOCH=<N>            # 任意正整数(我 register 回的 worker_epoch=1 即可)
CLAUDE_CODE_SESSION_ACCESS_TOKEN=<T>    # = work secret 的 session_ingress_token,任意值(我 ingress no-op)
NODE_EXTRA_CA_CERTS=<claude-remote-3rd/ccr-ingress/certs/cert.pem 的绝对路径>   # 让 worker 信任我的自签 TLS
# (CLAUDE_CODE_OAUTH_TOKEN 被删=void 0;推理用 worker 自己 settings.json 的 ANTHROPIC_BASE_URL/凭据,域外)
```
TLS 前置(一次性):`<APPROVED_HOST>`(如 `claude-staging.fedstart.com`,∈ `gHf` 白名单)经 `/etc/hosts` 指 `127.0.0.1`;`certs/cert.pem` 的 SAN = 该 host。

## `/work/poll` 的 work item 该喂的字段(seam)

orchestrator 从一条 work item 取这些去 spawn(对应 `$uf({sdkUrl, accessToken, useCcrV2, workerEpoch})`,L319988):

```jsonc
{
  "sessionId":            "<SESSION_ID>",
  "sdkUrl":               "wss://<APPROVED_HOST>:<DATA_PORT>/v2/session_ingress/ws/<SESSION_ID>",
  "session_ingress_token":"<任意>",       // → CLAUDE_CODE_SESSION_ACCESS_TOKEN
  "workerEpoch":          1,               // → CLAUDE_CODE_WORKER_EPOCH
  "useCcrV2":             true             // → CLAUDE_CODE_USE_CCR_V2=1
}
```
（work secret 的 `api_base_url` 是控制面自己的事;数据面 ingress 地址由 `sdkUrl` 决定。）

## 数据面 ingress(我这半)就绪点

`server.mjs`(`CCR_TLS=1 CCR_PORT=<DATA_PORT>`)已服务 worker 会敲的全部:
- `GET …/worker/events/stream`(SSE 下行,注入口)、`POST/PUT …/worker`(状态)、`POST …/worker/register`(→`{worker_epoch:1}`)、上行 `…/worker/{events,internal-events,events/delivery}`(捕获)。
- 注入/驱动:`POST /__inject`(下推 client_event);能力旗标 `CCR_AUTO_APPROVE`/`CCR_REGISTER_HOOK`/`CCR_MCP_SERVER` 等。
- E2E **不设** `CCR_FAKE_INFERENCE`(让 worker 真连模型上游)。

## 验证顺序(建议)

1. 控制面 orchestrator poll 到 work → spawn(用上面契约)→ 看我 ingress 出现 `sse-open`+`/worker/register`+`PUT …/worker idle`(= findings/02 的 L1)。
2. orchestrator 经数据面 `/__inject`(或控制面 `/v1/sessions/{id}/events` 若你也接了)注入 user 消息 → 真回合(= findings/03 的 L2)。
3. 即 E2E 闭环:RC 控制面 poll→spawn → CCR 数据面 ingress → 真 worker 回合。

## 已知边界(沿用 findings)

- worker 的 `--sdk-url` host 必须 ∈ `gHf`(5 个 approved host),scheme wss/https + 自签 CA 受信——这是唯一硬前置(findings/01)。
- 控制面 baseUrl 不受此约束(orchestrator 自选,可 localhost)。
- 一进程一 worker 身份(`CLAUDE_CODE_SESSION_ACCESS_TOKEN` spawn-time 注入);多 worker = 多 spawn。
