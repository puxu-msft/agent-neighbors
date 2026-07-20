# rc-bridge — third-party Claude Code Remote Control bridge
# rc-bridge —— 第三方 Claude Code Remote Control bridge

The `rc-bridge` member impersonates Claude Code's **Remote Control bridge** — the `claude remote-control` server-mode role: it registers an "environment", hands out work over a poll queue, and orchestrates spawning a real `claude` worker. Run the whole thing and you get a **standalone third-party Remote Control bridge server**. The inner core — the data plane the worker actually connects to — is the sibling [`ccr-ingress`](../ccr-ingress/) member (ADR-016). Relationship: **CCR ⊂ RC** — driving a worker needs only `ccr-ingress`; impersonating the *whole* Remote Control feature adds this `rc-bridge` control plane on top.

`rc-bridge` 成员冒充 Claude Code 的 **Remote Control bridge**——即 `claude remote-control` server 模式的角色:注册一个「environment」、用轮询队列派工、编排 spawn 一个真 `claude` worker。把它整套跑起来,就得到一个**独立的第三方 Remote Control bridge server**。内核——worker 真正连入的数据面——是同级的 [`ccr-ingress`](../ccr-ingress/) 成员(ADR-016)。关系:**CCR ⊂ RC**——驱动 worker 只需 `ccr-ingress`;冒充*整个* Remote Control 特性才在其上加这层 `rc-bridge` 控制面。

Analyzed build: **Claude Code 2.1.191** (Linux x64, Bun single-file executable). Report line numbers reference the shared `<repo-root>/refs/claude-code-2.1.191/app.pretty.js` (regenerate with the shared `../../exp/patch-full-claude-binary/extract-bundle.mjs`).

所逆 build:**Claude Code 2.1.191**(Linux x64,Bun 单文件可执行)。报告行号引用共享的 `<repo 根>/refs/claude-code-2.1.191/app.pretty.js`(用共享的 `../../exp/patch-full-claude-binary/extract-bundle.mjs` 重生)。

## Layout / 结构

`rc-bridge` is three layers over the data plane. **`engine/`** owns the lease-reclaim work-queue (a pluggable backend: in-memory by default, opt-in Redis via `RC_REDIS_URL` for cross-process queue sharing — [ADR-024](../docs/decisions/2026-07-03-rc-bridge-redis-work-queue.md)), the file-backed persisted state, and the work-secret / spawn-fields builders — no HTTP, pure mechanism. **`api/`** is the RC-native control plane + operator API + HTTP server over the engine; run it standalone via `api/bin.mjs`, or co-mount its `handleRcBridge(request, ctx)` export into another server (Stage-5). **`broker/`** is the orchestrator: register the environment, poll the engine queue with a lease heartbeat, and spawn a real `claude` worker per work item via the ccr-ingress spawn contract. The orchestrator imports the spawn contract from [`../ccr-ingress/src/spawn.mjs`](../ccr-ingress/src/spawn.mjs) — a single source of truth, no duplication.

`rc-bridge` 是数据面之上的三层。**`engine/`** 拥有 lease-reclaim 工作队列（可插拔后端：内存默认、经 `RC_REDIS_URL` opt-in Redis 供跨进程共享队列——[ADR-024](../docs/decisions/2026-07-03-rc-bridge-redis-work-queue.md)）、文件落盘的持久化 state、以及 work-secret / spawn-fields 构造器——无 HTTP、纯机制。**`api/`** 是引擎之上的 RC 原生控制面 + operator API + HTTP server;用 `api/bin.mjs` 独立跑,或把它导出的 `handleRcBridge(request, ctx)` co-mount 进另一个 server(Stage-5)。**`broker/`** 是 orchestrator:注册 environment、带 lease 心跳轮询引擎队列、按 work item 经 ccr-ingress spawn 契约 spawn 一个真 `claude` worker。orchestrator 从 [`../ccr-ingress/src/spawn.mjs`](../ccr-ingress/src/spawn.mjs) 引入 spawn 契约——唯一权威源、零重复。

```
rc-bridge/
├── engine/     index · store · work-queue/ · work        # lease-reclaim queue (pluggable backend) + persisted state + builders (pure, no HTTP)
│               work-queue/ = { index (factory) · memory · redis · contract.md }  # memory default, opt-in redis (ADR-024)
├── redis/      conn.mjs                                  # lazy-singleton redis client (RC_REDIS_URL / RC_REDIS_PREFIX), bun/node select
├── vendor/     bun-redis-compat/                         # node-redis API over Bun.RedisClient (vendored from sibling intercom)
├── api/        bin · server · control-plane · operator ·   # RC-native control plane + operator API over the engine
│               notifications · http-util · log             #   server.mjs exports handleRcBridge; notifications = push decision
├── broker/     bin · orchestrator · drive                  # register → poll → spawn a real worker; drive.mjs = operator CLI
├── scenarios/  spawn-contract.mjs   # stub-worker contract demo (no billing)
│               e2e-joint.mjs        # in-process real-worker E2E (rc-bridge ⨝ ccr-ingress; billing-gated)
│               push-decision.mjs    # server-driven push decision: requires_action + prefs (no billing)
│               cli-validate.mjs     # real claude CLI connects + speaks data-plane bytes, inference stubbed ($0)
├── test-selfcheck.mjs               # byte-contract guard (no billing)
└── reports/    01-06*.md            # the full static reverse-engineering of the bridge protocol
```

## Run & verify / 运行与验证

The self-check and spawn-contract scenario need no real binary and no billing. The joint E2E spawns a real inference turn (~$0.34, your own model channel) and is therefore opt-in.

自检与 spawn-contract scenario 无需真二进制、零计费。联合 E2E 会跑一次真推理回合(~$0.34,走你自管的模型渠道),故需显式开启。

```sh
bun test-selfcheck.mjs               # pure builders · ccr-ingress spawn contract · live mock-worker loop
bun scenarios/spawn-contract.mjs     # api + broker + stub worker → assert the exact spawn contract
bun api/bin.mjs                      # run the standalone RC bridge server (PORT 8787; RC_VERBOSE=1; RC_DATAPLANE_WSS=…)
bun broker/bin.mjs                   # orchestrator: register → poll the queue → spawn a real worker per work item
bun broker/drive.mjs queue-work sess1  # operator: queue a session   |   bun broker/drive.mjs say sess1 "hello"
# real-worker joint E2E (opt-in):  /etc/hosts needs  127.0.0.1 claude-staging.fedstart.com
RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Headline: redirect feasibility / 要点:重定向可行性

**No stock-binary env/config lever redirects the bridge control plane to a custom relay** — every override hook is stubbed dead in 2.1.191 (`getBridgeBaseUrlOverride()` returns `undefined`, base pinned to `api.anthropic.com`). But that does **not** mean you can't drive a real worker: you **skip the control plane** and impersonate the **data plane** directly (the `ccr-ingress` member's `--sdk-url` + approved-host TLS bypass — no patch, no `api.anthropic.com` MITM). Patching/MITM are only needed to impersonate the *control plane* itself. Full trace: [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md).

**stock 二进制没有任何 env/config 杠杆能把 bridge 控制面重定向到自建 relay**——2.1.191 里 override 钩子全是死桩 (`getBridgeBaseUrlOverride()` 返回 `undefined`、base 钉死 `api.anthropic.com`)。但这**不**等于无法驱动真 worker:**跳过控制面**、直接冒充**数据面**(`ccr-ingress` 成员的 `--sdk-url` + approved-host TLS 旁路——不打补丁、不 MITM `api.anthropic.com`)。打补丁/MITM 只在要冒充*控制面本身*时才需要。完整溯源见 [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md)。

> **UPDATE (2026-07-20 — [`../exp/rc-control-plane-mitm/`](../exp/rc-control-plane-mitm/)).** 若允许把 `api.anthropic.com` 重定向到本地(用户已授权),**冒充控制面本身(Route B)已实证打通**:真 `claude 2.1.214 remote-control` 用一份**完全伪造的 dummy `claudeAiOauth`** 过完 RC 本地资格门、注册进本地 MITM 控制面、跑起 work-poll 轮询循环——**零真实订阅、零二进制补丁**。这推翻了 reports 02/05 原先"本地门需真实登录态"的结论(该 gate 的本地检查全是明文字段读、无加密校验)。namespace 隔离,不改全局 hosts、不影响同伴。

## E2E result + local footprint / E2E 结果 + 本地足迹

The full third-party bridge E2E (L3) was achieved: this control plane + broker spawned a **real** `claude` 2.1.191 worker that connected to the `ccr-ingress` data plane and ran a real turn — `assistant: "E2E-OK"`, `result success $0.34276`. Self-consistency: `test-selfcheck.mjs` + `scenarios/spawn-contract.mjs` pass with no billing.

完整第三方 bridge E2E(L3)已达成:本控制面 + broker spawn 了一个**真** `claude` 2.1.191 worker、连上 `ccr-ingress` 数据面、跑了真回合——`assistant: "E2E-OK"`、`result success $0.34276`。自洽:`test-selfcheck.mjs` + `scenarios/spawn-contract.mjs` 零计费通过。

The E2E worker is **un-isolated by design** (matching the original run): it leaves a normal `~/.claude` session transcript, keyed by the worker's own UUID (not the bridge `--session-id`), under its cwd's project hash. It does **not** register as a neighbors peer. To run with zero local footprint, isolate like `ccr-ingress/l1.sh` (temp `CLAUDE_CONFIG_DIR` + scratch cwd + test namespace) — but a temp config has no login, so seed `~/.claude/.credentials.json` or the turn can't authenticate.

> **Note (2026-07-08, S5 — [ADR-039](../docs/decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md)).** The "does **not** register as a neighbors peer" statement is specific to **rc-bridge** workers (spawned via `createBridgeDriver` on the data plane, whose env rc-bridge does not own). It is **no longer universal**: a `managed-agents-api` **cloud** worker spawned via `/mcp` `spawn_peer` in **inherit** mode now DOES auto-join the intercom mesh (it loads the project `.claude`) and calls back into ma-api's `/mcp` with an unforgeable per-tree identity. Wiring rc-bridge workers as peers similarly is out of S5 scope (a separate effort).
>
> **UPDATE (2026-07-09, B — [ADR-041](../docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md)).** That separate effort is DONE: **a bridge worker CAN now be a first-class callback-capable peer** when spawned via `spawn_peer {backend:"bridge"}` (an engine-gated ma-api MCP tool). ma-api mints a per-worker token + isolated config-dir + the `ma-peers` `--mcp-config`, threads the identity across the work-item handoff (ma-api → rc-bridge engine → ccr-ingress spawn), and the worker calls back as `caller.kind:"worker"` under `--permission-mode bypassPermissions` (non-subset — its own built-ins work too). Billed-proven: BP5 (worker-identity callback) + BP10 (bypass non-subset) + BP6 (mesh join + reachability). **Caveat (mesh only):** ma-api's isolated config-dir is minted EMPTY — a deployment that wants its bridge peers in the intercom mesh must SEED intercom into that dir (ADR-041 Q3); the identity/callback capability needs no seed. The plain scenario/E2E worker described just above (spawned via `/v1`, NON-callback) is still un-isolated + not a peer — the peer capability is the `spawn_peer {backend:"bridge"}` path only.

E2E worker **按设计不隔离**(与原始 run 一致):会留一份正常的 `~/.claude` 会话 transcript,按 worker 自生 UUID(不是桥 `--session-id`)、落在其 cwd 的 project 哈希下;**不**注册成 neighbors peer。若要零本地足迹,照 `ccr-ingress/l1.sh` 隔离(临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace)——但临时 config 没登录,需 seed `~/.claude/.credentials.json`,否则回合无法鉴权。

## Reports (English) / 报告(英文)

The deep reverse-engineering write-ups stay English-only (the bilingual convention is for new/rewritten docs) and carry their own historical naming-transition banners. Index:

深逆向写作保持纯英文(双语约定面向新写/重写的文档)、各自带历史命名过渡 banner。索引:

| File | What |
|------|------|
| [`reports/01-architecture.md`](reports/01-architecture.md) | Two-plane model, session lifecycle, invocation modes, the Managed-Agents relationship, full endpoint map. |
| [`reports/02-registration-and-credentials.md`](reports/02-registration-and-credentials.md) | `POST /v1/environments/bridge`, the credential ladder, eligibility gating, third-party *dummy auth* & the comms-vs-model-channel scope boundary. |
| [`reports/03-transport.md`](reports/03-transport.md) | Poll loop (intervals/backoff/give-up), SSE inbound + POST outbound, reattach by sequence number, the three heartbeats. |
| [`reports/04-message-protocol.md`](reports/04-message-protocol.md) | The envelope + full inbound/outbound `payload.type` catalog; SDK control mapping; slash-command allowlist; push. |
| [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md) | Every redirect lever traced with accessor bodies; the `--sdk-url` data-plane route vs control-plane patch/MITM. |
| [`reports/06-extraction-method-and-lessons.md`](reports/06-extraction-method-and-lessons.md) | The contiguous-run + esbuild extraction method and reusable lessons. |
