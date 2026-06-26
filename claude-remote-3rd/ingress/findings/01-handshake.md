# L1 启动契约 + `--sdk-url` 主机闸(逆自 2.1.181)

> 黑盒自举到 L1 的协议事实。运行时 wire/debug 日志在同目录(已 gitignore),本文件是**结论沉淀**。

## 事件桥的真正触发:worker spawn 契约

事件桥(`setInternalEventReader`/CCRClient/WS 连接)**不是** env 能单独点起的——它由 orchestrator 按固定契约 spawn 一个 **bridge worker** 子进程:

```
claude --print --sdk-url <wsUrl> --session-id <id> \
       --input-format stream-json --output-format stream-json --replay-user-messages
env:  CLAUDE_CODE_ENVIRONMENT_KIND=bridge
      CLAUDE_CODE_SESSION_ACCESS_TOKEN=<ingress token>
      CLAUDE_CODE_USE_CCR_V2=1
      CLAUDE_CODE_WORKER_EPOCH=<n>
```

worker 侧:`this.transport = lsc(this.url, headers, sessionId, …)`(WS 传输,Bearer=ingress token), `this.ccrClient = new e8t(this.transport, this.url)` → `initialize()` → `/worker/register` → 心跳 `keep_alive` → `readInternalEvents`/`writeInternalEvent`。失败即 `cli_worker_lifecycle_init_failed` 退出。

`this.url` = `--sdk-url` 的值。localhost 形态由 `K0l()` 给出 `ws://<host>/v2/session_ingress/ws/<id>`。

其它路径:`fk()`(REPL bridge)由 SDK 传输 `connected` 时 `jbe(!0)` 激活,更重;orchestrator 自身需 `registerBridgeEnvironment`(账号授权,可 404「not available for your account」)。worker spawn 契约是最轻的 L1 入口。

### env 杠杆勘误:真正驱动 worker 的是 `--sdk-url`,不是这些 env(谢 olive-hawk 跨版本 heads-up)

早期曾列 `SESSION_INGRESS_URL` / `CLAUDE_BRIDGE_BASE_URL` / `CLAUDE_BRIDGE_OAUTH_TOKEN` / `CLAUDE_BRIDGE_SESSION_INGRESS_URL` / `CLAUDE_CODE_FORCE_BRIDGE` 为重定向杠杆,**实为误判**:

- 在 **2.1.181**:`SESSION_INGRESS_URL` 确有 reader,但喂的是 MCP-url 校验(`x6r`)/ remote 会话归因(`MMe()==="remote"`),**不重定向 worker 数据面 ingress**;`CLAUDE_BRIDGE_*` 系列**有惰性 env accessor(被调用时确会读 `process.env`)但全二进制零消费点**(无任何代码调用它),故对 worker 数据面**非 load-bearing**。
- olive-hawk 逆的 **2.1.191** 里这批 `CLAUDE_BRIDGE_*` 进一步成了**死桩**(accessor body `return;`)——可能 181→191 间收口。
- 结论:**worker 数据面 ingress 的唯一重定向杠杆是 `--sdk-url`**(配下面的 approved-host 白名单旁路)。`l1.sh`/`spawn.mjs` 仍设 `CLAUDE_BRIDGE_OAUTH_TOKEN` 只为对齐实证、无害保留,不是它在起作用。

> 注:`gHf` 白名单全程用 `claude-staging.fedstart.com`(FedStart staging 端点,避免动 `api.anthropic.com` 误伤真实用量)。下文旁路例子里的 host 以此为准。

## 拦路闸:`--sdk-url` 主机白名单(`jFl`)

```js
function jFl(e){ const t=new URL(e);
  if (gHf.has(t.hostname))
    return (t.protocol==="wss:"||t.protocol==="https:") ? null
         : "scheme … only wss:// and https:// are accepted";
  return `host ${t.hostname} is not an approved Anthropic endpoint`; }
```

`gHf`(approved hosts,**全硬编码、不可由 env 注入**):

- `api.anthropic.com`
- `api-staging.anthropic.com`
- `beacon.claude-ai.staging.ant.dev`
- `claude.fedstart.com`
- `claude-staging.fedstart.com`

→ `--sdk-url` 必须是 `wss://<上述之一>/…`(明文 ws / 任意 host 一律拒)。实证报错: `--sdk-url rejected: host "127.0.0.1" is not an approved Anthropic endpoint`。

## 由此定出的 L1 旁路(bounded,可行)

1. 把 approved host `claude-staging.fedstart.com` **解析到 127.0.0.1**(`/etc/hosts`,已由用户永久加入)。
2. 服务器升级为 **WSS**:自签证书 SAN=该 host;把自签 CA 路径给 `NODE_EXTRA_CA_CERTS`
   —— 二进制确认会「Appended extra certificates from NODE_EXTRA_CA_CERTS」。
3. `--sdk-url wss://claude-staging.fedstart.com:<port>/v2/session_ingress/ws/<id>`(`jFl` 只校验 hostname、不看 port)。

即:**approved-host 的 DNS 重定向 + 受信自签 TLS**。这是经典且正当的本地互操作做法(自有机器、自有二进制、不绕远程鉴权——鉴权在 ingress 侧=我们)。

## 状态(已推进至 E2E 闭环)

- ✅ 协议/握手/启动契约逆清;假 ingress 服务器已模块化(`src/` + `bin/`,见 [README](../README.md))。
- ✅ **L1 达成**(真 worker 连上假 ingress,approved-host DNS + 自签 TLS 旁路 `--sdk-url` 白名单)—— [findings/02](02-L1-achieved-http-sse.md)。
- ✅ **L2 达成**(注入 stream-json 驱动真回合)—— [findings/03](03-L2-inject-drives-turn.md)。
- ✅ **第三方 RC 完整 E2E 闭环**(2026-06-25,与 olive-hawk 控制面联合;真 worker 真回合 `result: E2E-OK`)—— 见 [README「E2E 闭环」](../README.md) + [E2E-spawn-contract.md](../E2E-spawn-contract.md)。
- ✅ `/etc/hosts` 的 `claude-staging.fedstart.com → 127.0.0.1` 由用户**永久加入**(不再是「实验后还原」的临时项)。
- ⛔ 唯一封死项:L3 provenance 伪造(三入站路径 origin 写死 `void 0`)—— [findings/04](04-L3-provenance-sanitized.md)。
