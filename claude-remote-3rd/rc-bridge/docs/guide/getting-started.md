# Getting started

本篇解决:在本机从零把 rc-bridge 跑通,按「零成本 → 真 CLI 连接 → billed 真回合」逐级验证,每条命令都可直接复制。

所有 `bun …` 命令的工作目录都是 [`rc-bridge/`](../../);前提是本机装了 Bun、且 `claude` 已登录在 `PATH` 上(仅真 worker 相关的步骤需要)。

## 阶梯总览

| 级别 | 命令 | 需要什么 | 计费 |
|---|---|---|---|
| L0 自检 | `bun test-selfcheck.mjs` | 无 | $0 |
| L1 spawn 契约 | `bun scenarios/spawn-contract.mjs` | 无(stub worker) | $0 |
| L2 独立服务 | `bun api/bin.mjs` + `bun broker/bin.mjs` + `bun broker/drive.mjs …` | 无(真 worker 需登录) | $0 |
| L3 真 CLI 连接 | `RC_CLI_VALIDATE=1 bun scenarios/cli-validate.mjs` | 真 `claude` 登录 + `/etc/hosts` + 证书 | $0 |
| L4 billed 真回合 | `RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs` | 同上 + 你的 model channel | ~$0.34 |

## L0 —— 字节契约自检(零成本)

```sh
bun test-selfcheck.mjs
```

纯 builder + ccr-ingress spawn 契约 + 一个 live mock-worker 回环,不需要真二进制、不计费。改了 engine/api 的构造逻辑后先跑它。

## L1 —— spawn 契约(零成本)

```sh
bun scenarios/spawn-contract.mjs
```

它启一个真的 `api/bin.mjs` 控制面 + `broker/bin.mjs` orchestrator,再用一个 **stub worker**(不是真 `claude`)顶替被 spawn 的进程,断言 poll→spawn 拼出的 argv/env 与 ccr-ingress 的 [`src/spawn.mjs`](../../../ccr-ingress/src/spawn.mjs) 契约逐字节一致:`--sdk-url wss://claude-staging.fedstart.com:8788/v2/session_ingress/ws/<session>`、`--session-id`、`--input-format stream-json`、`--replay-user-messages`,以及 env 里的 `CLAUDE_CODE_ENVIRONMENT_KIND=bridge`、`CLAUDE_CODE_USE_CCR_V2=1`、`CLAUDE_CODE_SESSION_ACCESS_TOKEN`、`NODE_EXTRA_CA_CERTS`。退出码 0 即通过。

## L2 —— 独立控制面 + broker + operator(零成本演示)

三个终端(或后台化):

```sh
# 终端 1:独立 RC bridge 控制面(protocol observatory),监听 http://127.0.0.1:8787
bun api/bin.mjs
# 可选 env:PORT(默认 8787)、RC_VERBOSE=1(dump bodies)、RC_DATAPLANE_WSS(spawn 时写给 worker 的数据面 base)

# 终端 2:orchestrator —— 注册 environment、轮询 /work/poll、每个 work item spawn 一个真 claude worker
bun broker/bin.mjs
# 可选 env:RC_CONTROL_BASE(默认 http://127.0.0.1:8787)、RC_CLAUDE / CLAUDE_BIN(默认 PATH 上的 claude)、
#          RC_NODE_EXTRA_CA_CERTS(ccr-ingress 自签 CA 路径,联合 E2E 用)、RC_POLL_MS(默认 1000)、RC_HEARTBEAT_MS(默认 10000)

# 终端 3:operator CLI —— 给运行中的控制面派活
bun broker/drive.mjs state                 # dump environments / sessions / work 队列
bun broker/drive.mjs queue-work sess1       # 入队一个 work item(orchestrator 下次轮询即 spawn)
bun broker/drive.mjs say sess1 "hello"      # 往某 session 的入站 SSE 注入一轮 user turn
```

只跑 `api/bin.mjs` + `drive.mjs` 而不开 broker,就是一个纯粹的**控制面观测台**:任何(被重定向来的)真 `claude` 打来的请求都会被接受并落日志。开了 broker,`queue-work` 才会真的 spawn worker;若 `RC_CLAUDE` 指向真 `claude` 且数据面可达,worker 会连上数据面——但那需要 approved-host + TLS,见下面 L3。

## L3 —— 真 `claude` CLI 连接(仍 $0)

```sh
RC_CLI_VALIDATE=1 bun scenarios/cli-validate.mjs
```

这一步 spawn 一个**真** `claude` worker,让它连上 `rc-bridge ⨝ ccr-ingress` 数据面、把真实的 connect 握手字节(SSE-open → GET/PUT `/worker` 状态)走一遍,但**不注入任何 turn**,所以不打 `/v1/messages`、$0。它是「真 CLI 接受我们的数据面 wire 并连上」的字节 oracle(不是「跑完一轮」)。

前提(脚本会 preflight 检查,缺则退出码 2):

- `/etc/hosts` 有 `127.0.0.1 claude-staging.fedstart.com`(worker 的 `--sdk-url` approved host 要能本地解析);
- 存在 [`ccr-ingress/certs/cert.pem`](../../../ccr-ingress/certs/)(SAN=`claude-staging.fedstart.com` 的自签证书,重生配方见 [`ccr-ingress/E2E-spawn-contract.md`](../../../ccr-ingress/E2E-spawn-contract.md));
- 本机 `claude` 已登录(可用 `RC_CLAUDE` / `CLAUDE_BIN` 覆盖二进制路径)。

## L4 —— billed 真回合(联合 E2E)

```sh
RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs ["<prompt>"]
```

单进程内跑通完整第三方 bridge E2E:起 ccr-ingress(TLS,8788)→ 起 rc-bridge 控制面(8787)→ 注册 env + 入队 session → 轮询拿 spawn 字段 → spawn 真 `claude` worker → 连上 → 注入 user turn → 等 worker 的 `result` → 断言 `E2E-OK`。

⚠️ 会跑**一次真推理回合**(~$0.34,走你自管的 model channel),并在 `~/.claude` 留一份 transcript(按设计不隔离)。默认拒绝运行,必须显式 `RC_E2E_BILL=1`。前提同 L3(`/etc/hosts` + 证书 + 登录)。

若要零本地足迹,照 [`ccr-ingress/l1.sh`](../../../ccr-ingress/) 的方式隔离(临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace)——但临时 config 没登录,需先 seed `~/.claude/.credentials.json`,否则回合无法鉴权。

## 下一步

- 把一个真 `claude remote-control`(而非我们自家的 JS broker)attach 到自建控制面:[Control-plane attach](control-plane-attach.md)。
- 理解 worker 连入的数据面细节:[Data plane](data-plane.md)。
- 跑不通时:[Troubleshooting](troubleshooting.md)。
