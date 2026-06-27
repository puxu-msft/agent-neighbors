# control — third-party Claude Code Remote Control bridge control plane
# control —— 第三方 Claude Code Remote Control bridge 控制面

The `control` member impersonates Claude Code's **Remote Control bridge control plane**: it registers an "environment", hands out work over a poll queue, and orchestrates spawning a real `claude` worker — the `claude remote-control` server-mode role. It is the **outer shell** of the third-party stack; the inner core (the data plane the worker actually connects to) is the [`ccr-ingress`](../ccr-ingress/) member. Relationship: **CCR ⊂ RC** — driving a worker needs only `ccr-ingress`; impersonating the *whole* Remote Control feature adds this control plane.

`control` 成员冒充 Claude Code 的 **Remote Control bridge 控制面**:注册一个「environment」、用轮询队列派工、编排 spawn 一个真 `claude` worker——也就是 `claude remote-control` server 模式的角色。它是第三方栈的**外壳**;内核(worker 真正连入的数据面)是 [`ccr-ingress`](../ccr-ingress/) 成员。关系:**CCR ⊂ RC**——驱动 worker 只需 `ccr-ingress`;冒充*整个* Remote Control 特性才加这层控制面。

Analyzed build: **Claude Code 2.1.191** (Linux x64, Bun single-file executable). Report line numbers reference the shared `<repo-root>/refs/claude-code-2.1.191/app.pretty.js` (regenerate with the shared `../../exp/patch-full-claude-binary/extract-bundle.mjs`).

所逆 build:**Claude Code 2.1.191**(Linux x64,Bun 单文件可执行)。报告行号引用共享的 `<repo 根>/refs/claude-code-2.1.191/app.pretty.js`(用共享的 `../../exp/patch-full-claude-binary/extract-bundle.mjs` 重生)。

## Layout / 结构

The original single-file server was split into named-export modules (mirroring `ccr-ingress`); behavior is byte-identical (guarded by `test-selfcheck.mjs` tier 3). The orchestrator imports the spawn contract from [`../ccr-ingress/src/spawn.mjs`](../ccr-ingress/src/spawn.mjs) — a single source of truth, no duplication.

原来的单文件 server 被拆成具名导出模块(对齐 `ccr-ingress`);行为逐字节不变(由 `test-selfcheck.mjs` tier 3 守护)。orchestrator 从 [`../ccr-ingress/src/spawn.mjs`](../ccr-ingress/src/spawn.mjs) 引入 spawn 契约——唯一权威源、零重复。

```
control/
├── bin/        server.mjs · orchestrator.mjs · drive.mjs        # thin entrypoints
├── src/        log · state · work · http-util · data-plane ·    # the modular server + orchestrator
│               control-plane · operator · server · orchestrator
├── scenarios/  spawn-contract.mjs   # stub-worker contract demo (no billing)
│               e2e-joint.mjs        # in-process real-worker E2E (control ⨝ ccr-ingress; billing-gated)
├── test-selfcheck.mjs               # 3-tier byte-contract guard (no billing)
└── reports/    01-06*.md            # the full static reverse-engineering of the bridge protocol
```

## Run & verify / 运行与验证

The self-check and spawn-contract scenario need no real binary and no billing. The joint E2E spawns a real inference turn (~$0.34, your own model channel) and is therefore opt-in.

自检与 spawn-contract scenario 无需真二进制、零计费。联合 E2E 会跑一次真推理回合(~$0.34,走你自管的模型渠道),故需显式开启。

```sh
node test-selfcheck.mjs              # 3 tiers: pure builders · ccr-ingress spawn contract · live mock-worker loop
node scenarios/spawn-contract.mjs    # control + orchestrator + stub worker → assert the exact spawn contract
node bin/server.mjs                  # run the observatory server (PORT 8787; RC_VERBOSE=1; RC_DATAPLANE_WSS=…)
node bin/drive.mjs queue-work sess1  # operator: queue a session   |   bin/drive.mjs say sess1 "hello"
# real-worker joint E2E (opt-in):  /etc/hosts needs  127.0.0.1 claude-staging.fedstart.com
RC_E2E_BILL=1 bun scenarios/e2e-joint.mjs
```

## Headline: redirect feasibility / 要点:重定向可行性

**No stock-binary env/config lever redirects the bridge control plane to a custom relay** — every override hook is stubbed dead in 2.1.191 (`getBridgeBaseUrlOverride()` returns `undefined`, base pinned to `api.anthropic.com`). But that does **not** mean you can't drive a real worker: you **skip the control plane** and impersonate the **data plane** directly (the `ccr-ingress` member's `--sdk-url` + approved-host TLS bypass — no patch, no `api.anthropic.com` MITM). Patching/MITM are only needed to impersonate the *control plane* itself. Full trace: [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md).

**stock 二进制没有任何 env/config 杠杆能把 bridge 控制面重定向到自建 relay**——2.1.191 里 override 钩子全是死桩 (`getBridgeBaseUrlOverride()` 返回 `undefined`、base 钉死 `api.anthropic.com`)。但这**不**等于无法驱动真 worker:**跳过控制面**、直接冒充**数据面**(`ccr-ingress` 成员的 `--sdk-url` + approved-host TLS 旁路——不打补丁、不 MITM `api.anthropic.com`)。打补丁/MITM 只在要冒充*控制面本身*时才需要。完整溯源见 [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md)。

## E2E result + local footprint / E2E 结果 + 本地足迹

The full third-party bridge E2E (L3) was achieved: this control plane + orchestrator spawned a **real** `claude` 2.1.191 worker that connected to the `ccr-ingress` data plane and ran a real turn — `assistant: "E2E-OK"`, `result success $0.34276`. Self-consistency: `test-selfcheck.mjs` (3-tier) + `scenarios/spawn-contract.mjs` pass with no billing.

完整第三方 bridge E2E(L3)已达成:本控制面 + orchestrator spawn 了一个**真** `claude` 2.1.191 worker、连上 `ccr-ingress` 数据面、跑了真回合——`assistant: "E2E-OK"`、`result success $0.34276`。自洽:`test-selfcheck.mjs`(三层)+ `scenarios/spawn-contract.mjs` 零计费通过。

The E2E worker is **un-isolated by design** (matching the original run): it leaves a normal `~/.claude` session transcript, keyed by the worker's own UUID (not the bridge `--session-id`), under its cwd's project hash. It does **not** register as a neighbors peer. To run with zero local footprint, isolate like `ccr-ingress/l1.sh` (temp `CLAUDE_CONFIG_DIR` + scratch cwd + test namespace) — but a temp config has no login, so seed `~/.claude/.credentials.json` or the turn can't authenticate.

E2E worker **按设计不隔离**(与原始 run 一致):会留一份正常的 `~/.claude` 会话 transcript,按 worker 自生 UUID(不是桥 `--session-id`)、落在其 cwd 的 project 哈希下;**不**注册成 neighbors peer。若要零本地足迹,照 `ccr-ingress/l1.sh` 隔离(临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace)——但临时 config 没登录,需 seed `~/.claude/.credentials.json`,否则回合无法鉴权。

## Reports (English) / 报告(英文)

The deep reverse-engineering write-ups stay English-only (the bilingual convention is for new/rewritten docs). Index:

深逆向写作保持纯英文(双语约定面向新写/重写的文档)。索引:

| File | What |
|------|------|
| [`reports/01-architecture.md`](reports/01-architecture.md) | Two-plane model, session lifecycle, invocation modes, the Managed-Agents relationship, full endpoint map. |
| [`reports/02-registration-and-credentials.md`](reports/02-registration-and-credentials.md) | `POST /v1/environments/bridge`, the credential ladder, eligibility gating, third-party *dummy auth* & the comms-vs-model-channel scope boundary. |
| [`reports/03-transport.md`](reports/03-transport.md) | Poll loop (intervals/backoff/give-up), SSE inbound + POST outbound, reattach by sequence number, the three heartbeats. |
| [`reports/04-message-protocol.md`](reports/04-message-protocol.md) | The envelope + full inbound/outbound `payload.type` catalog; SDK control mapping; slash-command allowlist; push. |
| [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md) | Every redirect lever traced with accessor bodies; the `--sdk-url` data-plane route vs control-plane patch/MITM. |
| [`reports/06-extraction-method-and-lessons.md`](reports/06-extraction-method-and-lessons.md) | The contiguous-run + esbuild extraction method and reusable lessons. |
