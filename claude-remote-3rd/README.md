# claude-remote-3rd — a third-party Claude Code session/bridge stack
# claude-remote-3rd —— 第三方 Claude Code session/bridge 栈

Claude Code drives every "remote" surface — Claude Code on the web, Remote Control, Teleport, Dispatch — through
**one** internal engine: reusable **agents** + **environments** + per-run **sessions**, driven by **events**, fed by
an **environment work-queue**. This project reconstructs that engine from the outside: three reverse-engineered,
mutually-consuming **third-party servers**, each impersonating one surface of it. Everything here is original
analysis; the raw extraction of Anthropic's proprietary binary is git-ignored and regenerated locally.

Claude Code 的每一个「远程」面——Claude Code on the web、Remote Control、Teleport、Dispatch——都跑在**同一个**内部引擎
上:可复用的 **agents** + **environments** + 每次运行的 **sessions**,由 **events** 驱动、由 **environment 工作队列**
喂入。本项目从外部重建这套引擎:三个逆向出来、彼此消费的**第三方 server**,各冒充其中一个面。此处全是原创分析;对
Anthropic 专有二进制的原始提取被 git-ignore、本地重生。

## The three surfaces (all "Role 4 — backend impersonator") / 三个面(都属「Role 4 后端冒充者」)

In the [four-role taxonomy](sessions/reverse-engineering/managed-agents-third-party-server.md) (extracted from the
binary's own Managed Agents docs), a "third-party server" can be the API client (Role 1), the self-hosted environment
worker (Role 2), the custom-tool/webhook sink (Role 3), or the **backend impersonator** (Role 4 — "be the cloud the
client talks to"). All three members here are Role 4, at different surfaces:

在[四角色 taxonomy](sessions/reverse-engineering/managed-agents-third-party-server.md)(取自二进制自带的 Managed Agents
文档)里,「第三方 server」可以是 API 客户端(Role 1)、自托管 environment worker(Role 2)、自定义工具/webhook 接收端
(Role 3),或 **后端冒充者**(Role 4——「成为客户端对话的那个云」)。本项目三个成员都是 Role 4,只是面不同:

| Member | Surface impersonated | Beta | Role 4 of… |
|---|---|---|---|
| [`ingress/`](ingress/) | the **CCR data plane** — the worker session-ingress (SSE in + POST out) | `ccr-byoc-2025-07-29` | the worker's data plane |
| [`control/`](control/) | the **RC bridge control plane** — environment register + work-poll | `environments-2025-11-01` | the bridge control plane |
| [`sessions/`](sessions/) | the public **Managed Agents `/v1/sessions`** API | `managed-agents-2026-04-01` | the cloud sessions API |

## One engine, an execution-location spectrum / 同一引擎,一条执行位置谱系

The product surfaces differ only in *where the agent loop and tools run* — everything rides the same
`agents`/`environments`/`sessions`/`events` + work-queue plumbing. Web runs loop+tools in Anthropic's cloud;
Managed-Agents self-hosted runs the loop in cloud but tools in your container; **Remote Control runs both locally and
the cloud is just a relay**; Teleport uploads local state to a cloud loop. `control/` (the bridge) is literally
Managed Agents' "self-hosted environment worker" productized — same `/v1/environments/{id}/work/...` queue, same
`reclaim_older_than_ms`.

各产品面只在*agent loop 与 tools 在哪跑*上不同——全都骑同一套 `agents`/`environments`/`sessions`/`events` + 工作队列
管道。Web 把 loop+tools 跑在 Anthropic 云;Managed-Agents 自托管把 loop 留在云、tools 放你的容器;**Remote Control 两者
都在本地、云只是中继**;Teleport 把本地状态上传到云端 loop。`control/`(bridge)其实就是 Managed Agents「自托管
environment worker」的产品化——同一个 `/v1/environments/{id}/work/...` 队列、同一个 `reclaim_older_than_ms`。

## How they compose: the real-worker E2E / 它们如何组合:真 worker E2E

`control` and `ingress` consume each other in one process: `control` is the **orchestrator** (it registers an
environment, hands out a work item with a `spawn` field), `ingress` owns the **spawn contract** + the **data plane**
the worker connects to. The relationship is exactly **CCR ⊂ RC**: driving a real worker needs only the data plane
(`ingress`); impersonating the whole Remote Control feature adds the control plane (`control`). The joint E2E
(`control/scenarios/e2e-joint.mjs`) spawns a real `claude` worker that connects to the in-process ingress and runs a
real turn — verified end to end (`assistant: "E2E-OK"`, `result success`).

`control` 与 `ingress` 在一个进程内互相消费:`control` 是**编排器**(注册 environment、发一个带 `spawn` 字段的 work
item),`ingress` 拥有 **spawn 契约** + worker 连入的**数据面**。关系正是 **CCR ⊂ RC**:驱动真 worker 只需数据面
(`ingress`);冒充整个 Remote Control 特性才加控制面(`control`)。联合 E2E(`control/scenarios/e2e-joint.mjs`)spawn 一个
真 `claude` worker、连上进程内 ingress、跑一次真回合——端到端验证通过(`assistant: "E2E-OK"`、`result success`)。

## Layout / 结构

```
claude-remote-3rd/
├── README.md            # this orientation hub
├── tools/
│   └── extract-bundle.mjs   # shared: extract + esbuild-beautify the claude Bun binary → gitignored repo-root refs/
├── ingress/             # CCR data plane (Bun; bin/ + src/ + scenarios/ + test-selfcheck + findings/)
├── control/             # RC control plane (Node; bin/ + src/ + scenarios/ + test-selfcheck + reports/)
└── sessions/            # Managed Agents /v1/sessions backend (Bun/TS; src/ + test/ + reverse-engineering/)
```

## Quick start / 快速上手

Each member self-verifies with no billing; the real-worker E2E is opt-in (it spawns a real inference turn, ~$0.34, on
your own model channel). The `ingress` data plane needs a one-time `/etc/hosts` entry so the worker's approved-host
`--sdk-url` resolves locally.

每个成员都能零计费自检;真 worker E2E 需显式开启(它会跑一次真推理回合,~$0.34,走你自管的模型渠道)。`ingress` 数据面
需一次性 `/etc/hosts` 条目,让 worker 的 approved-host `--sdk-url` 在本地解析。

```sh
cd control  && node test-selfcheck.mjs && node scenarios/spawn-contract.mjs   # control: 3-tier + spawn contract
cd ingress  && bun test-selfcheck.mjs                                          # ingress: 3-tier byte guard
cd sessions && bun install && bun test                                         # sessions: SDK-validated suite
# real-worker joint E2E (opt-in, ~$0.34):  /etc/hosts: 127.0.0.1 claude-staging.fedstart.com
cd control  && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Provenance & handling / 出处与处理

Reverse-engineered from a locally-installed `claude` (the analyzed builds are noted per member — `ingress` 2.1.181,
`control` 2.1.191). This is decompiled proprietary software studied for interoperability: the **analysis, scripts, and
servers are committed**; the **raw binary extraction** (`refs/claude-code-*/`) and runtime secrets (TLS certs, wire
logs) are **git-ignored / local-only**, never redistributed. No public-API stability guarantee — re-verify against the
live build.

逆向自本地安装的 `claude`(各成员标注所逆 build——`ingress` 2.1.181、`control` 2.1.191)。这是为互操作而研究的反编译专有
软件:**分析、脚本、server 已提交**;**原始二进制提取**(`refs/claude-code-*/`)与运行时机密(TLS 证书、wire log)
**git-ignore / 仅本地**,绝不再分发。无公开 API 稳定性保证——请对照实时 build 复核。
