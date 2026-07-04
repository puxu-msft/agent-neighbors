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
  rc-bridge["rc-bridge/ — RC bridge control plane<br/>(environments-2025-11-01)"] -->|register + work-poll| A1
  rc-bridge -->|create session| A2
  managed-agents-api["managed-agents-api/ — Managed Agents API<br/>(managed-agents-2026-04-01)"] -->|agents/env/sessions/events| A2
  ccr-ingress["ccr-ingress/ — CCR data plane<br/>(ccr-byoc-2025-07-29)"] -->|worker SSE in + POST out| A3
```

Three vertical pillars, each with horizontal layers (spec §2). Dependencies point strictly downward; `ccr-ingress` is the shared data-plane foundation, parallel to `rc-bridge`, never nested in it.

| Pillar | Surface impersonated | Sub-layers | Runtime |
|---|---|---|---|
| [`ccr-ingress/`](ccr-ingress/) | **PILLAR 1 — CCR data plane** — the worker session-ingress (SSE in + POST out) | `src/` (transport · protocol · driver · spawn) · `src/capabilities/` (tool-MITM · mcp-inject · hooks) · `bin/` | Bun |
| [`rc-bridge/`](rc-bridge/) | **PILLAR 2 — RC bridge** — environment register + work-poll; run whole = standalone RC server | `engine/` (work-queue · lifecycle · state · persistence) · `api/` (RC-native HTTP + operator surface) · `broker/` (poll→spawn glue) | Bun |
| [`managed-agents-api/`](managed-agents-api/) | **PILLAR 3 — public Managed Agents `/v1/sessions` API** | `core/` (persisted catalog) · `routes/` (2026-04 handlers) · `api-compat/` (version-negotiation seam) · `cloud-driver/` (in-proc claude — now carries the **permission/custom-tool control plane**: `requires_action`/`user.tool_confirmation` + custom-tool MCP) · `bridge-driver/` (delegate to `rc-bridge`) · `codex-driver/` (delegate to `codex-broker`'s Codex core — a third backend, ADR-029) | Bun |

> **Form C (2026-06-30):** [`acp-adapter/`](acp-adapter/) (the ACP↔Claude adapter) can now use `managed-agents-api/` as its execution backend (`CLAUDE_ACP_BACKEND=managed-agents`) — see [ROADMAP](ROADMAP.md) "Shipped" and [`acp-adapter/docs/managed-agents-and-acp.md`](acp-adapter/docs/managed-agents-and-acp.md). This is why `cloud-driver/` gained the permission/custom-tool control plane above.

> **codex-broker (2026-07-04):** [`codex-broker/`](codex-broker/) is an **external** member — it bridges to **Codex's official `app-server`** (not a reverse-engineered Claude surface), driving Codex as a subagent with **bidirectional SendMessage** (parent injects into a running turn via `turn/steer`; Codex output + approval gates flow back over a pluggable message bus, intercom-Redis being the first adapter). Three orthogonal axes (transport driver · bus adapter · relationship mode) keep it self-contained and extensible. It pools many Codex threads over one connection (routed by threadId), survives restarts via a SQLite thread registry + cross-process `thread/resume` (verified at runtime), and has a **peer mode** (`--mode peer`) letting several Claude peers drive Codex concurrently with isolated threads. Rationale: [ADR-027](docs/decisions/2026-07-04-codex-broker-transport.md) (transport; ACP disqualified by a source-verified info-loss probe) + [ADR-028](docs/decisions/2026-07-04-codex-broker-pooling.md) (pooling/resume/peer).

> **codex-broker as a third MA backend (2026-07-04):** `codex-broker`'s Codex core is now also a third `managed-agents-api` execution backend (cloud, bridge, **codex**) — `managed-agents-api/codex-driver/` wraps the shared `CodexConnection` pool so an MA `/v1/sessions` client with `config.type:"codex"` runs on Codex (the cloud-driver analog, in-proc; `MA_CODEX=1`). Rationale: [ADR-029](docs/decisions/2026-07-04-codex-broker-ma-backend.md).

> **codex-broker 作 MA 第三后端（2026-07-04）：** `codex-broker` 的 Codex 核心现在也是 `managed-agents-api` 的第三个执行后端（cloud、bridge、**codex**）——`managed-agents-api/codex-driver/` 包共享 `CodexConnection` 池，使 `config.type:"codex"` 的 MA `/v1/sessions` 客户端在 Codex 上跑（cloud-driver 的类比、in-proc；`MA_CODEX=1`）。理由：[ADR-029](docs/decisions/2026-07-04-codex-broker-ma-backend.md)。

## Execution-location spectrum / 执行位置谱系

The product surfaces differ only in *where the agent loop and tools run* — all ride the same plumbing. `rc-bridge` (the bridge) is literally Managed Agents' "self-hosted environment worker" productized (same `/v1/environments/{id}/work/...` queue, same `reclaim_older_than_ms`).

各产品面只在*agent loop 与 tools 在哪跑*上不同——全骑同一套管道。`rc-bridge`(bridge)其实就是 Managed Agents「自托管 environment worker」的产品化(同一 `/v1/environments/{id}/work/...` 队列、同一 `reclaim_older_than_ms`)。

| Feature | Loop runs | Tools run |
|---|---|---|
| Claude Code on the web | cloud | cloud |
| Managed Agents (self-hosted) | cloud | your container |
| **Remote Control** (this stack) | **local** | **local** (cloud relays) |
| Teleport | local state → cloud | cloud |

## How they compose: the real-worker E2E / 它们如何组合：真 worker E2E

`rc-bridge` and `ccr-ingress` consume each other in one process — exactly **CCR ⊂ RC**: driving a real worker needs only the data plane (`ccr-ingress`); impersonating the whole Remote Control feature adds the control plane (`rc-bridge`). The joint E2E (`rc-bridge/scenarios/e2e-joint.mjs`) was verified end to end (`assistant: "E2E-OK"`, `result success`).

`rc-bridge` 与 `ccr-ingress` 在一个进程内互相消费——正是 **CCR ⊂ RC**：驱动真 worker 只需数据面(`ccr-ingress`);冒充整个 Remote Control 特性才加控制面(`rc-bridge`)。联合 E2E(`rc-bridge/scenarios/e2e-joint.mjs`)端到端验证通过(`assistant: "E2E-OK"`、`result success`)。

```mermaid
sequenceDiagram
  participant Op as operator
  participant Ctl as rc-bridge (control plane)
  participant Orc as orchestrator
  participant W as real claude worker
  participant Ing as ccr-ingress (data plane, TLS)
  Op->>Ctl: POST /_queue-work {session}
  Orc->>Ctl: register env + GET /work/poll
  Ctl-->>Orc: work item { spawn: sdkUrl, token, epoch }
  Orc->>W: spawn (ccr-ingress spawnArgsFor/spawnEnvFor)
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
├── ccr-ingress/             # PILLAR 1 — CCR data plane (foundation, 0 deps)
│   ├── src/                 #   transport (TLS SSE in + POST out) · protocol · driver · spawn · wire-log
│   ├── src/capabilities/    #   control-surface capabilities: tool-MITM · mcp-inject · hooks
│   ├── bin/                 #   ingress server + drive entrypoints
│   └── (findings/ · certs/ · scenarios/ · test-selfcheck)
├── rc-bridge/               # PILLAR 2 — RC bridge; run whole = standalone RC server
│   ├── engine/              #   work-queue (lease-reclaim) · worker lifecycle · state · persistence
│   ├── api/                 #   RC-native HTTP adapter (environments-2025-11-01) + operator surface
│   ├── broker/              #   poll→spawn glue: long-poll queue, spawn real claude (consumes ccr-ingress)
│   └── (reports/ · scenarios/ · test-selfcheck)
└── managed-agents-api/      # PILLAR 3 — public Managed Agents /v1/sessions API
    ├── core/                #   persisted resource catalog: agents · environments · sessions · events · ids/sse/types
    ├── routes/              #   version-agnostic 2026-04 handlers
    ├── api-compat/          #   version-negotiation seam (dispatch on anthropic-beta)
    ├── cloud-driver/        #   execution backend A: in-process claude via stdio
    ├── bridge-driver/       #   execution backend B: delegate to ../rc-bridge
    ├── codex-driver/        #   execution backend C: delegate to ../codex-broker Codex core (ADR-029)
    └── (reverse-engineering/ · test/)

# external members (bridge to non-Claude / non-cloud surfaces; not pillars):
# ├── acp-adapter/          # ACP↔Claude adapter (Form C: can use managed-agents-api as backend)
# └── codex-broker/         # drive Codex (official app-server) as a subagent, bidirectional SendMessage
#     ├── src/codex/        #   CORE transport driver (app-server JSON-RPC + steer + gate answering)
#     ├── src/bus/          #   pluggable message bus (intercom-Redis first adapter)
#     └── src/relationship/ #   subagent mode (single-parent bind + gate round-trips)
```

Dependency DAG (spec §2): `ccr-ingress` (0 deps) ← `rc-bridge` (broker→ccr-ingress, api→engine) ; `managed-agents-api` (bridge-driver→`rc-bridge`+`ccr-ingress`). No cycles — `ccr-ingress` is the shared data plane both bridge paths use.

依赖图(spec §2)：`ccr-ingress`(0 依赖)← `rc-bridge`(broker→ccr-ingress、api→engine)；`managed-agents-api`(bridge-driver→`rc-bridge`+`ccr-ingress`)。无环——`ccr-ingress` 是两条 bridge 路径共用的数据面。

Design rationale: [`docs/decisions/`](docs/decisions/) · [`docs/specs/`](docs/specs/).

The binary extractor that regenerates the gitignored repo-root `refs/` is the shared [`exp/patch-full-claude-binary/extract-bundle.mjs`](../exp/patch-full-claude-binary/extract-bundle.mjs) (it extracts + esbuild-beautifies the `claude` Bun binary; reused by other experiments, so it lives outside this project).

重生那个被 gitignore 的 repo 根 `refs/` 的二进制提取器,是共享的 [`exp/patch-full-claude-binary/extract-bundle.mjs`](../exp/patch-full-claude-binary/extract-bundle.mjs)(它提取并 esbuild 美化 `claude` Bun 二进制;被其它实验复用,故置于本项目之外)。

## Setup / 安装前置

Requirements: a logged-in `claude` on PATH (`claude auth login`), `node` ≥ 18, and `bun` (all members run under Bun, as does the E2E). The real-worker E2E additionally needs a one-time `/etc/hosts` entry so the worker's approved-host `--sdk-url` resolves locally, plus the gitignored TLS cert (regen recipe in [`ccr-ingress/E2E-spawn-contract.md`](ccr-ingress/E2E-spawn-contract.md)).

需求：PATH 上有已登录的 `claude`(`claude auth login`)、`node` ≥ 18、`bun`(各成员与 E2E 均跑在 Bun 下)。真 worker E2E 还需一次性 `/etc/hosts` 条目(让 worker 的 approved-host `--sdk-url` 在本地解析)+ 被 gitignore 的 TLS 证书(重生方法见 [`ccr-ingress/E2E-spawn-contract.md`](ccr-ingress/E2E-spawn-contract.md))。

```sh
# one-time, for the E2E only (chosen so it never touches api.anthropic.com):
echo '127.0.0.1  claude-staging.fedstart.com' | sudo tee -a /etc/hosts
```

## Test — per member / 测试 —— 各模块独立

By design there is no aggregate runner: each member is tested in its own directory. The layering is `rc-bridge` → `ccr-ingress` (rc-bridge's broker consumes the `ccr-ingress` spawn contract), so the lower member can be tested first.

按设计无聚合 runner：每个成员在自己目录里测。分层是 `rc-bridge` → `ccr-ingress`(rc-bridge 的 broker 消费 `ccr-ingress` spawn 契约),可先测低层。

```sh
cd ccr-ingress       && bun test-selfcheck.mjs                              # 3-tier byte guard
cd rc-bridge         && bun test-selfcheck.mjs && bun scenarios/spawn-contract.mjs   # 3-tier + spawn contract
cd managed-agents-api && bun install && bun test                           # SDK-validated suite
# real-worker joint E2E (opt-in, ~$0.34, leaves a ~/.claude transcript):
cd rc-bridge         && RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Docs / 文档

- [`docs/roles.md`](docs/roles.md) — the four-role taxonomy (the conceptual hub) and where each member sits.
- [`docs/dispatch-surface.md`](docs/dispatch-surface.md) — why **Dispatch** is CLI-native local (background-agent daemon + `claude-cli://` deep-link), **not** a Desktop-spawn cloud surface — off the cloud-engine axis, with no wire to impersonate.
- [`docs/dispatch-internals.md`](docs/dispatch-internals.md) — deep reverse-engineering of the `claude agents` / `--bg` background-agent subsystem: daemon lifecycle, PTY worker state machine, control-socket IPC, security model, coordinator mode, teammates, and the dormant CCR/BYOC cloud backend.
- [`NOTICE.md`](NOTICE.md) — handling, provenance, operational safety.
- [`ROADMAP.md`](ROADMAP.md) — direction beyond 0.1.0.
- [`CHANGELOG.md`](CHANGELOG.md) — version history.
- [`docs/plans/`](docs/plans/) — historical implementation plans (executed as written; build records).
- Per-member deep reverse-engineering: [`rc-bridge/reports/`](rc-bridge/reports/), [`ccr-ingress/findings/`](ccr-ingress/findings/), [`managed-agents-api/reverse-engineering/`](managed-agents-api/reverse-engineering/).
