# L1 达成 + 真实传输是 HTTP/SSE(不是 WebSocket)

> 2026-06-25 实证:approved-host DNS 重定向 + 受信自签 TLS 旁路成功,worker 连上本地假 ingress。

## L1 结果(绿)

`bash claude-remote-3rd/ccr-ingress/l1.sh` → worker(真 `claude` 2.1.181)连上 `wss://claude-staging.fedstart.com:8788`, `Bearer poc-token` no-op 鉴权通过,持续 ~22s 与我们对话直到 timeout(非被拒即退)。证明:

- `--sdk-url` 主机白名单 `jFl/gHf` 旁路成立:**approved host + 自签 TLS(`NODE_EXTRA_CA_CERTS`)** 即可。
- 我们就是 ingress → 鉴权随便给。L1 connect + worker 注册/上报齐活。

## 关键发现:传输是 **HTTP REST + SSE**,路径里的 `/ws/` 是误导

`lsc(url)`:`wss:`→`https:`、`ws:`→`http:`,并把 path 追加 `/worker/events/stream`。
即 `--sdk-url wss://host/v2/session_ingress/ws/<id>` 实连:

| 方向 | 方法 + 路径 | 作用 |
|---|---|---|
| 下行(server→worker) | `GET …/<id>/worker/events/stream`(`Accept: text/event-stream`) | **SSE 推送通道** ← L3 注入口 |
| 上行(worker→server) | `PUT …/<id>/worker` `{"worker_status":"idle","worker_epoch":1,"external_metadata":{…}}` | worker 状态上报/心跳 |
| 读 | `GET …/<id>/worker` | 取 worker 状态 |
| 注册 | `POST …/worker/register` → `{worker_epoch}` | 仅在未由 env 给 epoch 时(`I6n`) |

SSE 帧带 `event_id`(reader 类 `n8t`,CCR 客户端 `e8t` 包装它)。worker 每 ~1s 重连 SSE,是因为 stub 立刻关流;需把流**保持打开**并按 SSE 帧格式下推事件。

请求头实样:`authorization: Bearer poc-token`、`anthropic-client-platform: claude_code_vscode`、`anthropic-version: 2023-06-01`、`user-agent: claude-code/2.1.181`。

## 下一步(L2/L3)

1. 服务器 SSE 端点改为**保持打开** + 实现 `GET/PUT /worker` → worker 持稳定单流(L1 完全干净)。
2. 逆 `n8t` 的 SSE 帧格式(`id:`/`event:`/`data:` envelope + internal event schema)。
3. L2:下推一个良性 internal event 被 worker 吃下。
4. L3:下推 `peer`/`channel`/`coordinator` origin 的 queued_command,观测唤醒。
