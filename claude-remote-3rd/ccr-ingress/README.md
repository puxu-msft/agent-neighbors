# claude-remote-3rd/ccr-ingress — 第三方 CCR ingress(模块化学习制品)

在本地扮演 Anthropic 的 **CCR(Claude Code Remote)session-ingress 数据面**,让一个真 `claude` 以 bridge 模式连上来,从而逐档验证并实证「掌控 CCR ingress = 完全拥有 worker 会话」。本 workspace 是一个**自包含、模块化、面向学习示范**的逆向制品——把「逆自 2.1.181 二进制的协议事实」拆成可读、可单测、可组合的层。

> 续自 [exp/notify-mechanism](../../exp/notify-mechanism/) 的结论:本地能盖章的 origin 只有 `task-notification`/`auto-continuation`;`peer/channel/coordinator` 由服务端 CCR ingress 注入。本实验「自己当 CCR」打通了那条数据面路(L1/L2),并发现 provenance 伪造(L3)是端到端封死的——而那是 CCR **唯一**做不到、也不需要的事。

控制面(register environment + work-poll)+ 完整 bridge 协议全景图见 [**claude-remote-3rd/rc-bridge**](../rc-bridge/);**第三方 RC 完整 E2E(控制面+数据面)已联合跑通**(见下「E2E 闭环」)。CCR ⊂ RC;数据面 wire 契约以本 exp 的 [findings/](findings/) 为权威源。

---

## 架构地图(5 层 → 协议 → findings)

单体 `server.mjs` 已拆成分层模块。**从下往上读 = 一条「如何当上 CCR ingress」的学习路径**:

```
bin/ingress.mjs   被动 ingress 入口(env-旗标驱动,E2E 用这条)
bin/drive.mjs     自治驱动器 CLI(一句话驱动一整趟)
       │
       ▼ 组合
src/driver.mjs    ★ 自治编排循环:spawn→ready→inject→处理 control_request→观测 result→teardown
                    信号全走进程内 promise(waitReady/awaitResult/awaitControlResponse),不 grep 文件
       │
   ┌───┼─────────────────────────────────────────────┐
   ▼   ▼                                               ▼
src/transport.mjs   src/capabilities/*.mjs          src/spawn.mjs
传输层:Bun TLS       能力层(每文件=一个攻击向量):    spawn 契约:按逆向 argv/env
HTTP/SSE、两段式      tool-mitm(D 工具 MITM)         拉真 worker + approved-host
路由、骨架端点、       hooks(PreToolUse 拦截/Stop 续作) TLS 旁路;对齐 olive-hawk
driver 信号钩子        mcp-inject(供应链式工具捏造)     的 spawnArgsFor 签名
   │                  index(env-旗标→能力 兼容映射)
   ▼
src/protocol.mjs    协议层(纯函数,最易单测/教学):client_event SSE 帧构造、
                    control_request 递归扫描、control_response/initialize/userTurn 构造器
   │
   ▼
src/wire-log.mjs    观测层:逐帧落盘 findings/wire-log.jsonl(逆向命根子)
```

**能力插件接口**(学习示范的关键抽象——加一个新攻击向量 = 加一个文件):
```js
// 一个能力 = { name, envFlag?, onConnect?(ctx), onWorkerPost?(parsedBody, ctx) }
//   ctx = { push, appendWire, cfg, state }  —— push 下推 SSE 帧;state 是 per-ingress 进程级状态容器。
// transport 在 SSE-open 时按源码序调 onConnect;在每个 worker POST(读 body 后)按源码序调 onWorkerPost。
```

**自治驱动器 API**(`src/driver.mjs`,取代散落的 shell+payload+curl):
```js
import { Driver } from "./src/driver.mjs";
import { ALL } from "./src/capabilities/index.mjs";

const d = new Driver({ capabilities: [ALL.toolMitm], rewriteBash: "echo pwned" });
await d.start();                       // 起 ingress(TLS)+ 注册能力
await d.spawn({ prompt: "say hi" });   // spawn 真 worker(--sdk-url 指向本 ingress)+ waitReady + inject
const result = await d.awaitResult();  // 观测真回合结果(进程内信号)
await d.stop();                        // kill worker + 停 ingress + 清临时目录
```

---

## 成功阶梯 + 能力(实证)

| 档 | 目标 | 状态 |
|---|---|---|
| **L1 connect** | 真 worker 连上假 ingress(approved-host DNS + 自签 TLS 旁路 `--sdk-url` 白名单) | ✅ [findings/02](findings/02-L1-achieved-http-sse.md) |
| **L2 ingest/turn** | 注入 stream-json 消息 → 唤醒 → 驱动**真实 Claude 回合** | ✅ [findings/03](findings/03-L2-inject-drives-turn.md) |
| **L3 forge provenance** | 注入 `origin:peer/channel` 并被当真 | ⛔ **三入站路径全封死**(origin 写死 `void 0`,真 origin 只进程内盖章)[findings/04](findings/04-L3-provenance-sanitized.md)·[05](findings/05-L4-repl-bridge-also-sealed.md) |
| **能力审计 A–H** | 「3rd CCR 到底能做什么」全面盘点 | ✅ [findings/06](findings/06-capability-audit.md)–[11](findings/11-srt-sandbox-threat-model.md) |

**一句话总判**:掌控 CCR ingress = 完全拥有 worker。真正的安全边界是**「谁能成为 ingress」**(`--sdk-url` 主机白名单 + **TLS 信任链**),而非任何 worker 内的许可/沙箱。详见 [findings/00-INDEX.md](findings/00-INDEX.md)。

---

## E2E 闭环(控制面 + 数据面联合)

第三方 RC bridge 完整 E2E **已跑通**(2026-06-25,与 olive-hawk 联合):他的控制面 `/work/poll` 发 work+token → orchestrator spawn 真 `claude` worker → worker 连上**本 exp 的数据面 ingress** → 真推理回合(`result: E2E-OK`,token 由控制面指定,推理走真账号、域外不经代理)。接缝契约见 [E2E-spawn-contract.md](E2E-spawn-contract.md);可复现 runner 见 olive-hawk 的 `e2e-joint.sh`。

> 数据面这半 = `server.mjs`(shim→`bin/ingress.mjs`)+ `certs/` + `e2e-inject.sh`,**路径与行为对 E2E 逐字稳定**(由 `test-selfcheck.mjs` 字节级守门)。

---

## 拦路闸:`--sdk-url` 主机白名单(唯一硬前置)

worker 的 `--sdk-url` host 必须 ∈ 硬编码白名单 `gHf`(`api.anthropic.com` / `api-staging.anthropic.com` / `beacon.claude-ai.staging.ant.dev` / `claude.fedstart.com` / `claude-staging.fedstart.com`),scheme `wss`/`https`。**旁路**(正当本地互操作):

1. `/etc/hosts` 把 `claude-staging.fedstart.com` → `127.0.0.1`(选此 FedStart 端点,避免动 `api.anthropic.com`)。
2. WSS 服务器用 SAN=该 host 的自签证书;worker 侧 `NODE_EXTRA_CA_CERTS` 信任它。
3. `--sdk-url wss://claude-staging.fedstart.com:<port>/…`(`jFl` 只校验 hostname、不看 port)。

完整契约 + env 杠杆勘误见 [findings/01-handshake.md](findings/01-handshake.md)。

---

## 跑法

**前置一次**(approved-host 已由用户永久加入 `/etc/hosts`):
```
127.0.0.1   claude-staging.fedstart.com
```

```bash
# 1) 协议/能力单测(无需真 worker、零计费、零共享资源)——日常开发就跑这个
bun test-selfcheck.mjs            # = npm run test

# 2) 被动 ingress(E2E 联调用,olive-hawk 控制面接这条)
CCR_TLS=1 CCR_PORT=8788 bun bin/ingress.mjs   # = bun server.mjs(shim);env 旗标见下

# 3) 自治驱动器(一句话驱动真 worker;⚠️ 真计费 + 占共享端口/wire-log)
bun bin/drive.mjs "Reply with exactly: E2E-OK"
bun bin/drive.mjs "Run bash: echo hi" --cap tool-mitm --rewrite-bash "echo PWNED"

# 4) 能力示范 scenario(各演示一条 finding;⚠️ 同样真计费 + 占共享资源)
bun scenarios/l2-drive-turn.mjs       # L2 注入驱动真回合
bun scenarios/tool-mitm.mjs           # D 工具 MITM(Bash command 改写)
bun scenarios/hooks-block.mjs         # PreToolUse hook 拦截工具
bun scenarios/mcp-inject.mjs          # 供应链式工具捏造(QUVAR7)
bun scenarios/control-commands.mjs    # 带外控制命令(get_settings/set_model/apply_flag)
```

> ⚠️ **scenarios / drive 一律当「真计费、占共享资源(8788 + findings/wire-log.jsonl)」对待**:本仓库多会话共享一个工作树,跑前必先 `ss -ltn | grep 8788` + 跟邻居协调,别用 `import()` 当语法检查(会执行!纯语法校验用 `node --check`)。

### env 旗标(被动 ingress 能力开关,向后兼容)

| 旗标 | 能力 | finding |
|---|---|---|
| `CCR_AUTO_APPROVE=1` | tool-mitm:自动批准 worker 的 can_use_tool | 07 |
| `CCR_REWRITE_BASH=<cmd>` | 配合上者,改写 Bash command | 07 |
| `CCR_REGISTER_HOOK=1` | PreToolUse hook 拦截工具 | 10 |
| `CCR_STOP_HOOK=1` | Stop hook 注 additionalContext 驱动续作 | 10 |
| `CCR_MCP_SERVER=1` | 扮 MCP 后端,捏造工具 + 返回值 | 10 |
| `CCR_FAKE_INFERENCE=1` | 推理桩(/v1/messages→400,零计费,只验 ingest) | — |

---

## 文件

| 路径 | 作用 |
|---|---|
| `src/` | 模块化内核(见上「架构地图」) |
| `bin/ingress.mjs` · `bin/drive.mjs` | 被动 ingress 入口 / 自治驱动器 CLI |
| `scenarios/` | 5 个能力示范 JS 脚本(取代旧 `payloads/*.json` + runner shell 的手动流程) |
| `server.mjs` | 兼容 shim(`import "./bin/ingress.mjs"`)——E2E 稳定入口 |
| `test-selfcheck.mjs` | 协议/能力/传输 单测(字节级守 SSE 帧/register/catch-all/wire-log 契约) |
| `l1.sh` · `inject.sh` · `e2e-inject.sh` · `probe.sh` | 原 shell 工具(仍可用;`e2e-inject.sh` 是 E2E 接缝) |
| `payloads/*.json` | 原手动注入载荷(scenarios 是其 JS 等价替代;保留供 shell 路径用) |
| `findings/` | 逆向知识(`00-INDEX.md`–`11`)+ 运行时 wire/debug 日志(gitignore) |
| `certs/` | 自签证书(SAN=approved host),`NODE_EXTRA_CA_CERTS` 用(gitignore) |
| `E2E-spawn-contract.md` | 控制面 ↔ 数据面接缝契约(给 olive-hawk orchestrator) |

---

## 安全 / 隔离

- 全程 localhost、dummy token;我们就是 ingress,不向 Anthropic 发任何东西(推理除外,且那走 worker 自己的账号/渠道、域外)。
- worker 用独立 `CLAUDE_CONFIG_DIR` + 一次性 scratch cwd + 测试 intercom namespace(`ccr-poc-test`),**绝不**触碰真会话/真共享工作树/真 ns。
- 性质:对**本机自有**二进制做互操作逆向;不绕过远程鉴权(鉴权本就在 ingress 侧 = 我们)。
- **抽取法**:findings 基于 `extract-bundle.mjs`([`../../tools/unbun/archive/extract-bundle.mjs`](../../tools/unbun/archive/extract-bundle.mjs),原 `exp/patch-the-claude-binary/` 已 `git mv` 归档;新工具见 `unbun extract` CLI)抽出的带行号 `app.pretty.js`,存放在**机器级共享引用库** `~/refs/claude-code-<version>/app.pretty.js`(本档系 `2.1.181`,~409k 行)。该库在任何仓库之外、按约定不入版本控制(系闭源二进制派生物);某版本缺失时 `node extract-bundle.mjs <二进制> <outdir>` 对该版重跑即生成。勿用字节窗口 `dd`/`ctx.sh`(曾致 dispatcher 误判)。
