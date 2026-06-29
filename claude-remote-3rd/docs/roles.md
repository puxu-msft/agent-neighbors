# The four-role taxonomy — how a third party plugs into Claude Code
# 四角色 taxonomy —— 第三方如何接入 Claude Code

This is the conceptual hub of `claude-remote-3rd`. "Third-party server" is not one thing — Claude Code's session engine admits **four distinct integration roles**. This taxonomy was extracted from the binary's own Managed Agents documentation; the full write-up lives in [`managed-agents-api/reverse-engineering/managed-agents-third-party-server.md`](../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md). This page is the short orientation that places the three members.

这是 `claude-remote-3rd` 的概念枢纽。「第三方 server」不是单一概念——Claude Code 的 session 引擎容许**四种不同的集成角色**。这套 taxonomy 取自二进制自带的 Managed Agents 文档；完整版见 [`managed-agents-api/reverse-engineering/managed-agents-third-party-server.md`](../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md)。本页是把三个成员对位进去的简短定位。

## The four roles / 四种角色

| # | Role | Your server is… | Who runs the loop / tools | Connectivity | Credential |
|---|------|-----------------|---------------------------|--------------|------------|
| 1 | **API client / orchestrator** | the brain driving sessions | Anthropic / Anthropic | you dial out (REST + SSE) | `x-api-key` (org key) |
| 2 | **Self-hosted environment worker** | the sandbox / compute | Anthropic / **you** | you long-poll out only | environment key |
| 3 | **Custom-tool handler + webhook sink** | the tool logic / event sink | Anthropic / Anthropic (+ your tools) | you dial out; Anthropic POSTs to you | `x-api-key` + `whsec_…` |
| 4 | **Backend impersonator / proxy** | standing in for `api.anthropic.com` | you (or you forward) | a Claude SDK/CLI dials **you** | whatever you choose to honor |

Roles 1–3 are **blessed, documented** integration points. Role 4 is the un-blessed "be the cloud" direction (mock / record / proxy / MITM) — feasible only because the wire format is plain and documented. **All three members of this project are Role 4**, each impersonating a different surface of the same engine.

Role 1–3 是**被祝福、有文档**的集成点。Role 4 是未被祝福的「成为云」方向(mock / record / proxy / MITM)——可行,只因 wire 格式朴素且有文档。**本项目三个成员都是 Role 4**,各冒充同一引擎的不同面。

## Where the members sit / 成员对位

| Member | Role 4 of which surface | The wire it serves |
|---|---|---|
| [`ccr-ingress/`](../ccr-ingress/) | the **CCR data plane** — the session-ingress a worker connects to | SSE in (`…/worker/events/stream`) + POST out (`…/worker/events`, `PUT …/worker`) |
| [`rc-bridge/`](../rc-bridge/) | the **RC bridge control plane** — environment registration + work-poll | `POST /v1/environments/bridge`, `GET …/work/poll`, `POST /v1/sessions` |
| [`managed-agents-api/`](../managed-agents-api/) | the public **Managed Agents `/v1/sessions`** API | `/v1/{agents,environments,sessions}` + `/v1/sessions/{id}/events` (send) + `…/events/stream` (SSE) |

Note the lineage: `rc-bridge` (the bridge control plane) is literally **Role 2 (self-hosted environment worker) productized** — Claude Code ships `claude remote-control` as a turnkey worker that long-polls Anthropic's `/v1/environments/{id}/work/...` queue, the same queue a developer's own Role-2 worker would poll. So the same role appears twice: as the public MA self-hosted worker, and as the consumer Remote Control feature.

注意这条脉络:`rc-bridge`(bridge 控制面)其实就是 **Role 2(自托管 environment worker)的产品化**——Claude Code 把 `claude remote-control` 作为一个开箱即用的 worker 发布,它出站轮询 Anthropic 的 `/v1/environments/{id}/work/...` 队列,正是开发者自己的 Role-2 worker 会轮询的同一个队列。所以同一角色出现两次:作为公开 MA 自托管 worker,以及作为消费级 Remote Control 特性。

## The scope boundary / 职责边界

Role 4 impersonation covers the **relay / comms boundary** — the credentials the client sends (`Bearer`, `x-api-key`, `session_ingress_token`) are **no-op'd, not forged**, because *we* became the server that validates them. It does **not** cover the **model/inference channel**: the agent loop still talks to a model upstream, which is the user's own separately-owned channel and out of scope. "Inference still bills the real account" is by design, not a gap.

Because auth is a load-bearing no-op (a real CLI must connect), the operational **perimeter is bind-address + resource limits, not authentication** — servers bind `127.0.0.1` by default and enforce DoS/footgun caps (body/batch/session/SSE), per the production-hardening decision record [`decisions/2026-06-29-production-hardening.md`](decisions/2026-06-29-production-hardening.md) ADR-018. Adding real client auth is explicitly rejected: it would break the impersonator.

Role 4 冒充覆盖的是 **relay / 通信边界**——客户端发来的凭据(`Bearer`、`x-api-key`、`session_ingress_token`)被 **no-op、不是伪造**,因为*我们*成了校验它们的那个 server。它**不**覆盖**模型/推理渠道**:agent loop 仍与上游模型对话,那是用户自管的独立渠道、属域外。「推理仍计入真账号」是设计如此,不是缺口。

由于 auth 是承重的 no-op(真 CLI 必须连进来),运行**周界是绑定地址 + 资源上限、不是鉴权**——server 默认绑 `127.0.0.1` 并强制 DoS/footgun 上限(body/batch/session/SSE),见生产硬化决策记录 [`decisions/2026-06-29-production-hardening.md`](decisions/2026-06-29-production-hardening.md) ADR-018。加真客户端鉴权被明确否决:那会破坏替代器。
