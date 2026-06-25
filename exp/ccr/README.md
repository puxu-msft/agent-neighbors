# exp/ccr — 第三方 CCR ingress 自举实验

**目标**:在本地扮演 Anthropic 的 **CCR(Claude Code Remote)ingress**,让一个真 `claude` 以 remote/bridge 模式连上来,逐档验证能否注入 `peer`/`channel`/`coordinator` origin 的消息——即 [exp/notify-mechanism](../notify-mechanism/) 判定为「服务端专属、本地不可达」的那条真·寻址推送唤醒路径。

> 续自 notify-mechanism 的结论:本地能盖章的 origin 只有 `task-notification`/`auto-continuation`;`peer/channel/coordinator` 由服务端 CCR ingress 注入。本实验检验「自己当 CCR」能否打通那条路。

## 可行性为何翻转(侦察证据,2.1.181)

notify-mechanism 当时判「架构封死」,但二进制里其实有一整套**本地可设的 env 杠杆** + 显式 remote 模式:

- **指向任意 ingress**:`eJi = process.env.SESSION_INGRESS_URL ?? process.env.ANTHROPIC_BASE_URL`;另有 `CLAUDE_BRIDGE_SESSION_INGRESS_URL` / `CLAUDE_BRIDGE_BASE_URL` / `CLAUDE_BRIDGE_USE_CCR_V2` / `CLAUDE_BRIDGE_OAUTH_TOKEN`。
- **localhost 走明文 ws**:`K0l()` —— host 含 `localhost`/`127.0.0.1` 时 child 连
  `ws://<host>/v2/session_ingress/ws/<sessionId>`(`ws` 非 `wss`、路径 `v2`,**无需 TLS**)。
- **注册握手**(orchestrator 路径):`I6n()` = `POST <base>/worker/register`,`Authorization: Bearer <token>` → `{worker_epoch:<number>}`。
- **work secret**:`z0l()` 解 base64url JSON `{version:1, session_ingress_token, api_base_url}`。
- **remote 入口**:`CLAUDE_CODE_ENTRYPOINT` ∈ `remote|remote_baku|remote_cowork|remote_desktop|remote_mobile`;`MMe()==="remote"` 用 `CLAUDE_CODE_REMOTE_SESSION_ID` + `SESSION_INGRESS_URL`。
- **鉴权在 ingress 侧**(=我们)→ 实验里一律 **no-op 放行**。

## 方法:纯本地静态逆向 + 黑盒自举

服务器对未知端点/帧一律 **stub + 逐字节落盘**;拉 child(`--debug`)→ 看它敲什么、卡哪一步(`v(...)` 调试灯串)→ 补刚好让它过去的最小响应 → 重复。**不** MITM 真实流量、**不**碰 Anthropic 账号——全程自给(自己的二进制 + 自己的机器)。

## 成功阶梯

| 档 | 目标 | 状态 |
|---|---|---|
| **L1 connect** | 真 child 连上假 ingress、注册握手返回成功 | ⏳ 进行中 |
| **L2 ingest** | 推一个良性内部事件(transcript hydrate 等)被 child 吃下 | — |
| **L3 inject** | 推 `peer`/`channel`/`coordinator` origin 的 queued_command,观测 idle child 带该 origin 醒来 | — |

L3 首探捷径:`CLAUDE_CODE_REMOTE_RAW_EVENTS_FILE`(「raw events file」)若能从文件喂原始事件,或可绕开网络推送。

## 拦路闸:`--sdk-url` 主机白名单(L1 现状)

worker 用 `--sdk-url` 指定 ingress WS,但二进制有硬校验 `jFl`:host 必须 ∈ 硬编码白名单
`gHf` = {`api.anthropic.com`, `api-staging.anthropic.com`, `beacon.claude-ai.staging.ant.dev`,
`claude.fedstart.com`, `claude-staging.fedstart.com`},且 scheme 必须 `wss://`/`https://`。
实证报错:`--sdk-url rejected: host "127.0.0.1" is not an approved Anthropic endpoint`。

**旁路**(正当本地互操作:approved-host DNS 重定向 + 受信自签 TLS):
1. `/etc/hosts` 把 `claude-staging.fedstart.com` 指向 `127.0.0.1`(选这个 FedStart 端点,**避免**动 `api.anthropic.com` 误伤真实用量)。
2. WSS 服务器用 SAN=该 host 的自签证书;child 侧 `NODE_EXTRA_CA_CERTS` 信任它(二进制确认会加载)。
3. `--sdk-url wss://claude-staging.fedstart.com:<port>/…`(`jFl` 只校验 hostname、不看 port)。

完整契约 + 证据见 [findings/01-handshake.md](findings/01-handshake.md)。

## 文件

- `server.mjs` — 假 CCR ingress(Bun;HTTP/HTTPS + WS/WSS),逐帧落盘;`POST /__inject` 把一帧推给 child WS(L3 手动注入)。`CCR_TLS=1` 起 WSS。
- `l1.sh` — L1 一键验证:本进程树内起 WSS ingress + 按 **worker spawn 契约**拉真 `claude`(`--sdk-url wss://<approved-host>` + `CLAUDE_CODE_ENVIRONMENT_KIND=bridge` + `NODE_EXTRA_CA_CERTS`),强隔离(临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 ns),判定 `ws-open`/`register`/`keep_alive`。
- `probe.sh` — 二进制协议探针(封装 notify-mechanism 的 `ctx.sh`)。
- `certs/` — 自签证书(SAN=approved host),`NODE_EXTRA_CA_CERTS` 用;已 gitignore。
- `findings/` — 协议笔记(`01-handshake.md` 等);运行时 wire/debug 日志(已 gitignore,我们自己的流量)。

## 跑法

L1 需把一个 approved host 解析到本地(见下「拦路闸」)。**用户代办一次**(实验后还原):

```
# /etc/hosts 加一行:
127.0.0.1   claude-staging.fedstart.com
```

然后:

```bash
bash exp/ccr/l1.sh                      # 自起 WSS ingress + 拉 worker,直接给判定
tail -f exp/ccr/findings/wire-log.jsonl # (可选)另开终端看 ingress 侧逐帧
```

## 安全 / 隔离

- 全程 localhost、dummy token;我们就是 ingress,不向 Anthropic 发任何东西。
- child 用独立 `CLAUDE_CONFIG_DIR` + 一次性 scratch cwd + 测试 intercom namespace,**绝不**触碰真会话/真共享工作树/真 ns(承 redis/aliveState 隔离教训)。
- 性质:对**本机自有**二进制做互操作逆向;不绕过远程鉴权(鉴权本就在 ingress 侧)。

## Kill 标准

唯一硬墙:若注册握手要求 child **会去密码学校验**(而非仅转发给我们)的服务端签名 JWT,L1 卡死。实验在 register 步最快暴露;真撞上则如实记录止于该档。
