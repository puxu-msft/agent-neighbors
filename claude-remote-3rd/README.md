# claude-remote-3rd — a third-party Claude Code session/bridge stack
# claude-remote-3rd —— 第三方 Claude Code session/bridge 栈

Claude Code drives its **cloud** "remote" surfaces — Claude Code on the web, Remote Control, Teleport — through **one** internal engine: reusable **agents** + **environments** + per-run **sessions**, driven by **events**, fed by an **environment work-queue**. This project reconstructs that engine from the outside: three reverse-engineered, mutually-consuming **third-party servers**, each impersonating one surface of it. (**Dispatch** is a separate, *local* spawn surface — CLI daemon + `claude-cli://` deep-link, no cloud wire — see [`docs/dispatch-surface.md`](docs/dispatch-surface.md).)

Claude Code 的**云**「远程」面——Claude Code on the web、Remote Control、Teleport——都跑在**同一个**内部引擎上：可复用的 **agents** + **environments** + 每次运行的 **sessions**,由 **events** 驱动、由 **environment 工作队列** 喂入。本项目从外部重建这套引擎：三个逆向出来、彼此消费的**第三方 server**,各冒充其中一个面。(**Dispatch** 是另一个*本地* spawn 面——CLI daemon + `claude-cli://` deep-link、无云 wire——见 [`docs/dispatch-surface.md`](docs/dispatch-surface.md)。)

> Handling: independent reverse-engineering for interoperability research — see [`NOTICE.md`](NOTICE.md). The raw binary extraction and runtime secrets are git-ignored / local-only.
>
> 处理：为互操作研究的独立逆向——见 [`NOTICE.md`](NOTICE.md)。原始二进制提取与运行时机密 git-ignore / 仅本地。

## One engine, three Role-4 surfaces / 一引擎,三个 Role-4 面

All three members are **"Role 4 — backend impersonator"** (see the [four-role taxonomy](docs/roles.md)), each standing in for a different surface of the shared engine:

三个成员都是 **「Role 4 后端冒充者」**(见[四角色 taxonomy](docs/roles.md)),各替代共享引擎的不同面：

```mermaid
flowchart TB
  subgraph engine["one engine — agents · environments · sessions · events · work-queue"]
    A1["/v1/environments + work-queue"]
    A2["/v1/sessions + events (SSE)"]
    A3["/v1/code/sessions/{id}/worker/*"]
  end
  control["control/ — RC bridge control plane<br/>(environments-2025-11-01)"] -->|register + work-poll| A1
  control -->|create session| A2
  sessions["sessions/ — Managed Agents API<br/>(managed-agents-2026-04-01)"] -->|agents/env/sessions/events| A2
  ingress["ingress/ — CCR data plane<br/>(ccr-byoc-2025-07-29)"] -->|worker SSE in + POST out| A3
```

| Member | Surface impersonated | Runtime |
|---|---|---|
| [`ingress/`](ingress/) | the **CCR data plane** — the worker session-ingress (SSE in + POST out) | Bun |
| [`control/`](control/) | the **RC bridge control plane** — environment register + work-poll | Node |
| [`sessions/`](sessions/) | the public **Managed Agents `/v1/sessions`** API | Bun / TS |

## Execution-location spectrum / 执行位置谱系

The product surfaces differ only in *where the agent loop and tools run* — all ride the same plumbing. `control` (the bridge) is literally Managed Agents' "self-hosted environment worker" productized (same `/v1/environments/{id}/work/...` queue, same `reclaim_older_than_ms`).

各产品面只在*agent loop 与 tools 在哪跑*上不同——全骑同一套管道。`control`(bridge)其实就是 Managed Agents「自托管 environment worker」的产品化(同一 `/v1/environments/{id}/work/...` 队列、同一 `reclaim_older_than_ms`)。

| Feature | Loop runs | Tools run |
|---|---|---|
| Claude Code on the web | cloud | cloud |
| Managed Agents (self-hosted) | cloud | your container |
| **Remote Control** (this stack) | **local** | **local** (cloud relays) |
| Teleport | local state → cloud | cloud |

## How they compose: the real-worker E2E / 它们如何组合：真 worker E2E

`control` and `ingress` consume each other in one process — exactly **CCR ⊂ RC**: driving a real worker needs only the data plane (`ingress`); impersonating the whole Remote Control feature adds the control plane (`control`). The joint E2E (`control/scenarios/e2e-joint.mjs`) was verified end to end (`assistant: "E2E-OK"`, `result success`).

`control` 与 `ingress` 在一个进程内互相消费——正是 **CCR ⊂ RC**：驱动真 worker 只需数据面(`ingress`);冒充整个 Remote Control 特性才加控制面(`control`)。联合 E2E(`control/scenarios/e2e-joint.mjs`)端到端验证通过(`assistant: "E2E-OK"`、`result success`)。

```mermaid
sequenceDiagram
  participant Op as operator
  participant Ctl as control (control plane)
  participant Orc as orchestrator
  participant W as real claude worker
  participant Ing as ingress (data plane, TLS)
  Op->>Ctl: POST /_queue-work {session}
  Orc->>Ctl: register env + GET /work/poll
  Ctl-->>Orc: work item { spawn: sdkUrl, token, epoch }
  Orc->>W: spawn (ingress spawnArgsFor/spawnEnvFor)
  W->>Ing: connect --sdk-url (approved-host TLS)  [sse-open]
  Op->>Ing: push(userTurn)  [in-process]
  W->>W: real inference turn
  W-->>Ing: POST /worker/events { assistant, result }
  Note over W,Ing: result success → "E2E-OK"
```

## Layout / 结构

```
claude-remote-3rd/
├── README.md · NOTICE.md · ROADMAP.md · CHANGELOG.md · docs/roles.md   # docs (bilingual)
├── ingress/   # CCR data plane    (bin/ + src/ + scenarios/ + test-selfcheck + findings/)
├── control/   # RC control plane  (bin/ + src/ + scenarios/ + test-selfcheck + reports/)
└── sessions/  # Managed Agents backend (src/ + test/ + reverse-engineering/)
```

The binary extractor that regenerates the gitignored repo-root `refs/` is the shared [`exp/patch-full-claude-binary/extract-bundle.mjs`](../exp/patch-full-claude-binary/extract-bundle.mjs) (it extracts + esbuild-beautifies the `claude` Bun binary; reused by other experiments, so it lives outside this project).

重生那个被 gitignore 的 repo 根 `refs/` 的二进制提取器,是共享的 [`exp/patch-full-claude-binary/extract-bundle.mjs`](../exp/patch-full-claude-binary/extract-bundle.mjs)(它提取并 esbuild 美化 `claude` Bun 二进制;被其它实验复用,故置于本项目之外)。

## Setup / 安装前置

Requirements: a logged-in `claude` on PATH (`claude auth login`), `node` ≥ 18, and `bun` (for `ingress`/`sessions` and the E2E). The real-worker E2E additionally needs a one-time `/etc/hosts` entry so the worker's approved-host `--sdk-url` resolves locally, plus the gitignored TLS cert (regen recipe in [`ingress/E2E-spawn-contract.md`](ingress/E2E-spawn-contract.md)).

需求：PATH 上有已登录的 `claude`(`claude auth login`)、`node` ≥ 18、`bun`(供 `ingress`/`sessions` 与 E2E)。真 worker E2E 还需一次性 `/etc/hosts` 条目(让 worker 的 approved-host `--sdk-url` 在本地解析)+ 被 gitignore 的 TLS 证书(重生方法见 [`ingress/E2E-spawn-contract.md`](ingress/E2E-spawn-contract.md))。

```sh
# one-time, for the E2E only (chosen so it never touches api.anthropic.com):
echo '127.0.0.1  claude-staging.fedstart.com' | sudo tee -a /etc/hosts
```

## Test — per member / 测试 —— 各模块独立

By design there is no aggregate runner: each member is tested in its own directory. The layering is control → ingress (control consumes `ingress/src/spawn.mjs`), so the lower member can be tested first.

按设计无聚合 runner：每个成员在自己目录里测。分层是 control → ingress(control 消费 `ingress/src/spawn.mjs`),可先测低层。

```sh
cd ingress  && bun test-selfcheck.mjs                                # 3-tier byte guard
cd control  && node test-selfcheck.mjs && node scenarios/spawn-contract.mjs   # 3-tier + spawn contract
cd sessions && bun install && bun test                               # SDK-validated suite
# real-worker joint E2E (opt-in, ~$0.34, leaves a ~/.claude transcript):
cd control  && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Docs / 文档

- [`docs/roles.md`](docs/roles.md) — the four-role taxonomy (the conceptual hub) and where each member sits.
- [`docs/dispatch-surface.md`](docs/dispatch-surface.md) — why **Dispatch** is CLI-native local (background-agent daemon + `claude-cli://` deep-link), **not** a Desktop-spawn cloud surface — off the cloud-engine axis, with no wire to impersonate.
- [`docs/dispatch-internals.md`](docs/dispatch-internals.md) — deep reverse-engineering of the `claude agents` / `--bg` background-agent subsystem: daemon lifecycle, PTY worker state machine, control-socket IPC, security model, coordinator mode, teammates, and the dormant CCR/BYOC cloud backend.
- [`NOTICE.md`](NOTICE.md) — handling, provenance, operational safety.
- [`ROADMAP.md`](ROADMAP.md) — direction beyond 0.1.0.
- [`CHANGELOG.md`](CHANGELOG.md) — version history.
- [`docs/plans/`](docs/plans/) — historical implementation plans (executed as written; build records).
- Per-member deep reverse-engineering: [`control/reports/`](control/reports/), [`ingress/findings/`](ingress/findings/), [`sessions/reverse-engineering/`](sessions/reverse-engineering/).
