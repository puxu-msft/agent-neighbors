# exp/ccr — 第三方 CCR ingress 自举实验

**目标**:在本地扮演 Anthropic 的 **CCR(Claude Code Remote)ingress**,让一个真 `claude` 以 remote/bridge 模式连上来,逐档验证能否注入 `peer`/`channel`/`coordinator` origin 的消息——即 [exp/notify-mechanism](../notify-mechanism/) 判定为「服务端专属、本地不可达」的那条真·寻址推送唤醒路径。

> 续自 notify-mechanism 的结论:本地能盖章的 origin 只有 `task-notification`/`auto-continuation`;`peer/channel/coordinator` 由服务端 CCR ingress 注入。本实验检验「自己当 CCR」能否打通那条路。

## 可行性为何翻转(侦察证据,2.1.181)

notify-mechanism 当时判「架构封死」,实则**驱动真 worker 根本不必碰控制面**:数据面(CCR ingress)
可达,真正起作用的杠杆是 **`--sdk-url` + approved-host TLS 旁路 + bridge-worker env**:

- **真正的重定向杠杆 = `--sdk-url`**:worker 连 `--sdk-url` 指定的 ingress(`lsc()` 把 `wss:`→`https:` 后追加
  `/worker/events/stream`)。配 **approved-host DNS 重定向 + 自签 TLS**(见下「拦路闸」)即可指向本地,**不打补丁、不碰 api.anthropic.com**。
- **bridge-worker env**(`l1.sh` 实际用到、load-bearing):`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`、
  `CLAUDE_CODE_USE_CCR_V2=1`、`CLAUDE_CODE_WORKER_EPOCH`、`CLAUDE_CODE_SESSION_ACCESS_TOKEN`。
- **work secret**:`z0l()` 解 base64url JSON `{version:1, session_ingress_token, api_base_url}`(orchestrator 路径,我们走 worker-spawn 时非必需)。
- **鉴权在 ingress 侧**(=我们)→ 实验里一律 **no-op 放行**。

> ⚠️ **env 杠杆勘误**(谢邻居 olive-hawk 的跨版本 heads-up):早期我列的 `SESSION_INGRESS_URL` / `CLAUDE_BRIDGE_BASE_URL` / `_OAUTH_TOKEN` / `_SESSION_INGRESS_URL` / `CLAUDE_CODE_FORCE_BRIDGE` **并非 worker 数据面 ingress 的重定向杠杆**。在 2.1.181:`SESSION_INGRESS_URL` 确有 reader,但喂的是 MCP-url 校验(`x6r`)/ remote 会话归因(`MMe()==="remote"`),**不重定向 worker ingress**;`CLAUDE_BRIDGE_*` 系列**有惰性 env accessor(被调用时确会读 `process.env`)但全二进制零消费点**(无任何代码调用),故对 worker 数据面非 load-bearing。olive-hawk 逆的 **2.1.191** 里这批 `CLAUDE_BRIDGE_*` 进一步成了**死桩(accessor body `return;`)**——可能 181→191 间收口。**真正驱动 worker 的是 `--sdk-url`,不是这些 env。**

## 方法:纯本地静态逆向 + 黑盒自举

服务器对未知端点/帧一律 **stub + 逐字节落盘**;拉 child(`--debug`)→ 看它敲什么、卡哪一步(`v(...)` 调试灯串)→ 补刚好让它过去的最小响应 → 重复。**不** MITM 真实流量、**不**碰 Anthropic 账号——全程自给(自己的二进制 + 自己的机器)。

## 成功阶梯

| 档 | 目标 | 状态 |
|---|---|---|
| **L1 connect** | 真 worker 连上假 ingress(approved-host DNS + 自签 TLS 旁路 `--sdk-url` 白名单) | ✅ [findings/02](findings/02-L1-achieved-http-sse.md) |
| **L2 ingest/turn** | 注入任意 stream-json 消息 → 唤醒 → 驱动**真实 Claude 回合** | ✅ [findings/03](findings/03-L2-inject-drives-turn.md) |
| **L3 forge provenance** | 注入 `origin:peer/channel` 并被当真 | ⛔ **所有入站路径封死**:`--print`(`Dr`)、`bridge:sdk`(`ci`)、`bridge:repl`(`a`)三处 origin 全写死 `void 0`,`origin:peer` 是死分支;真 origin 只由进程内 send 工具盖章 [findings/04](findings/04-L3-provenance-sanitized.md)·[05](findings/05-L4-repl-bridge-also-sealed.md) |
| **能力审计** | 「3rd CCR 到底能做什么」全面盘点 | ✅ **`bash_command` 无人值守任意命令执行实证**(无模型/无沙箱/无许可/$0)+ 驱动/外泄/工具 MITM/控制命令/上下文投毒/推理 MITM [findings/06](findings/06-capability-audit.md) |

**关系**:第三方 CCR(本 exp,**数据面**内核·实证)⊂ 第三方 Remote Control。控制面(register environment + work-poll)
+ 完整 bridge 协议全景图 + 双平面 observatory 见邻居 olive-hawk 的 [**exp/remote-control**](../remote-control/)(**外壳**·静态)。
两者各司其职、互链去重:数据面 wire 契约以本 exp 的 [findings/](findings/) 为权威源。

**统一 orientation**:三个 exp 是**同一引擎、不同 beta** 下「第三方 server 插入」的不同角色,统一锚到 managed-agents 逆向的四角色 taxonomy([exp/managed-agents/reverse-engineering/](../managed-agents/reverse-engineering/managed-agents-third-party-server.md)):本 exp(CCR ingress)= **Role 4「backend impersonator-proxy」的数据面**(冒充 worker 连接的后端、`--sdk-url`+TLS 旁路接管);CCR ⊂ RC(控制面)。

**总评**:第三方 CCR ingress **完全成立**——wake + content 通道整条归我们,能注入消息并驱动真实回合。
唯 peer/channel 的**服务端断言 provenance** **不可伪造**:worker 入站层三条路径全把 origin 写死 `void 0`、
根本不从 wire 读 origin,真 origin 只由进程内可信 send 工具用 harness 自己的 task 上下文盖章。
notify-mechanism 原判「客户端不可伪造」结论对、理由要修正(不是够不着 CCR,而是入站层不读 wire origin)。

传输是 **HTTP REST + SSE**(非 WebSocket)。完整协议/契约见 [findings/](findings/)。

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
