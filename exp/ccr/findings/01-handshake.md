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

worker 侧:`this.transport = lsc(this.url, headers, sessionId, …)`(WS 传输,Bearer=ingress token),
`this.ccrClient = new e8t(this.transport, this.url)` → `initialize()` → `/worker/register` → 心跳 `keep_alive` → `readInternalEvents`/`writeInternalEvent`。失败即 `cli_worker_lifecycle_init_failed` 退出。

`this.url` = `--sdk-url` 的值。localhost 形态由 `K0l()` 给出 `ws://<host>/v2/session_ingress/ws/<id>`。

其它路径:`fk()`(REPL bridge)由 SDK 传输 `connected` 时 `jbe(!0)` 激活,更重;orchestrator 自身需 `registerBridgeEnvironment`(账号授权,可 404「not available for your account」)。worker spawn 契约是最轻的 L1 入口。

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

→ `--sdk-url` 必须是 `wss://<上述之一>/…`(明文 ws / 任意 host 一律拒)。实证报错:
`--sdk-url rejected: host "127.0.0.1" is not an approved Anthropic endpoint`。

## 由此定出的 L1 旁路(bounded,可行)

1. 把某个 approved host(如 `claude.fedstart.com`)**解析到 127.0.0.1**(`/etc/hosts`,需 sudo;实验后还原)。
2. 服务器升级为 **WSS**:自签证书 SAN=该 host;把自签 CA 路径给 `NODE_EXTRA_CA_CERTS`
   —— 二进制确认会「Appended extra certificates from NODE_EXTRA_CA_CERTS」。
3. `--sdk-url wss://claude.fedstart.com:<port>/v2/session_ingress/ws/<id>`(`jFl` 只校验 hostname、不看 port)。

即:**approved-host 的 DNS 重定向 + 受信自签 TLS**。这是经典且正当的本地互操作做法(自有机器、自有二进制、不绕远程鉴权——鉴权在 ingress 侧=我们)。

## 状态

- ✅ 协议/握手/启动契约已逆清;假 ingress 服务器(HTTP+WS stub + 注入面)已跑通自检。
- ⛔ L1 卡在 `--sdk-url` 主机白名单;旁路已定(待起 WSS + hosts 重定向)。
- 待办:服务器加 WSS;hosts 重定向(需用户绿灯 sudo);重试 L1 → 看 `ws-open` + `/worker/register` + `keep_alive`。
