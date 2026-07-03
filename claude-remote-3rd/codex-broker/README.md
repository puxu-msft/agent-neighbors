# codex-broker — drive Codex as a subagent, with bidirectional SendMessage
# codex-broker —— 以 subagent 方式驱动 Codex，双向 SendMessage

The `codex-broker` member lets a Claude session **drive Codex like a subagent**: the parent (a Claude peer) and the Codex "subagent" exchange **SendMessages mid-flight** — the parent injects instructions into a running Codex turn, and Codex's output, questions, and approval gates flow back as messages the parent answers. Unlike the other members of this stack (which impersonate Claude Code's own cloud surfaces), `codex-broker` bridges to **Codex's official `app-server` protocol** — it is not reverse-engineered and not Claude. It is deliberately **self-contained**: intercom is one pluggable message-bus adapter, not a hard dependency.

`codex-broker` 成员让一个 Claude 会话**像对待 subagent 那样驱动 Codex**：父方（一个 Claude 同伴）与 Codex「subagent」**运行中互发 SendMessage**——父把指令注入正在跑的 Codex turn，Codex 的输出、提问、审批闸门作为消息回流、由父应答。与本栈其他成员（冒充 Claude Code 自家云面）不同，`codex-broker` 桥接的是 **Codex 官方 `app-server` 协议**——非逆向、非 Claude。它刻意**自成一体**：intercom 是一个可插拔的消息总线 adapter，而非硬依赖。

Analyzed surface: **Codex CLI 0.139.0** `app-server` v2 JSON-RPC. Protocol types are generated via `codex app-server generate-ts --experimental` into [`src/codex/.generated/`](src/codex/.generated/). Transport decision recorded in [ADR-027](../docs/decisions/2026-07-04-codex-broker-transport.md).

所逆面：**Codex CLI 0.139.0** 的 `app-server` v2 JSON-RPC。协议类型经 `codex app-server generate-ts --experimental` 生成到 [`src/codex/.generated/`](src/codex/.generated/)。传输决策记于 [ADR-027](../docs/decisions/2026-07-04-codex-broker-transport.md)。

## Three orthogonal axes / 三条正交轴

The design is three axes composed in `broker.mjs`. Adding an implementation to any axis touches none of the others — this is how the first scenario (subagent) does not pollute future extensibility.

设计是三条轴在 `broker.mjs` 组合。任一轴新增实现都不碰其余轴——这是第一场景（subagent）不污染未来可扩展性的方式。

| Axis / 轴 | Now / 本期 | Later (no core change) / 未来（不改核心） |
|---|---|---|
| **transport driver** `src/codex/` | direct `codex app-server` | ACP driver, another runtime |
| **bus adapter** `src/bus/` | intercom-Redis | managed-agents events, direct-parent channel |
| **relationship mode** `src/relationship/` | subagent SendMessage | peer collaboration, group, managed-agents driver |

The seam rule: `src/codex/` knows neither intercom nor "subagent"; the relationship layer knows no app-server details; the bus layer knows neither Codex nor relationship semantics.

接缝规则：`src/codex/` 不认识 intercom 也不认识「subagent」；relationship 层不认识 app-server 细节；bus 层不认识 Codex 也不认识关系语义。

## Layout / 结构

```
codex-broker/
├── src/
│   ├── codex/            CORE — Codex app-server driver (ignorant of intercom/subagent)
│   │   ├── transport.mjs   JSONL app-server client (vendored + 3 changes: experimentalApi,
│   │   │                     server-request answering, turn/steer; direct-spawn only)
│   │   ├── protocol.mjs     pure method/param/response builders; turn/steer needs expectedTurnId;
│   │   │                     safe-default server-request responses
│   │   ├── events.mjs       agent-neutral event model; server-request gates -> neutral
│   │   │                     requires-action events (no app-server method names leak upward)
│   │   ├── session.mjs      bidirectional state machine: idle inject -> turn/start,
│   │   │                     running inject -> turn/steer; held-gate map + timeout + reject-all
│   │   └── .generated/      exact protocol types from `codex app-server generate-ts` (regenerable)
│   ├── bus/
│   │   ├── port.mjs         MessageBusPort contract + InMemoryBus (register/beat/send/poll+ack)
│   │   └── intercom.mjs     intercom-Redis adapter: synthetic codex-<ulid> sid, beat, per-message claim
│   ├── relationship/
│   │   └── subagent.mjs     single-parent binding; output + gate round-trips to the bound parent
│   ├── broker.mjs          daemon: session ⨝ bus ⨝ relationship + poll/beat loops + pidfile reap
│   └── bin.mjs             CLI: auth + namespace fail-fast prechecks; graceful shutdown
├── scenarios/             standalone runners (steer/bus/subagent contracts + billed e2e)
└── test-selfcheck.mjs     tiered no-billing guard (protocol/session/bus/relationship)
# ADR -> repo-root docs/decisions/2026-07-04-codex-broker-transport.md
# shared infra via ../shared/{log,lifecycle,redis/conn}.mjs
```

## Run & verify / 运行与验证

**Prerequisites:** Codex must be authenticated (`codex login`), and — for the intercom bus — the broker must run in the **same repo namespace** as the Claude peers (set `INTERCOM_PROJECT_DIR`/cwd to the repo, or `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`). `bin.mjs` fails fast on missing auth and warns on namespace.

**前置：** Codex 须已认证（`codex login`），且——对 intercom 总线——broker 须与 Claude 同伴跑在**同一 repo 命名空间**（把 `INTERCOM_PROJECT_DIR`/cwd 设为该 repo，或设 `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`）。`bin.mjs` 对缺认证 fail-fast、对命名空间告警。

The tiered self-check needs no real binary and **no billing**. The E2E spawns a real Codex turn (~$0.3 on your own model channel) and is therefore opt-in.

分层自检无需真二进制、**零计费**。E2E 会跑一次真 Codex 回合（~$0.3、走你自管模型渠道），故需显式开启。

```bash
bun test-selfcheck.mjs                                   # $0 — protocol/session/bus/relationship
bun scenarios/subagent-contract.mjs                      # $0 — full bidirectional loop (fakes)
CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-subagent.mjs   # ~$0.3 — real codex turn + turn/steer
bun src/bin.mjs --alias codex --cwd /path/to/repo        # run the daemon
```

The billed E2E was verified end to end: parent SendMessage → `turn/start`, mid-turn `turn/steer` accepted while running, assistant `"READY"` flowed back to the parent over an **in-memory** bus loopback. The **intercom** adapter's wire (send-ref threading — on which the parent-answered-gate correlation depends — and per-message claim) is verified by the Redis-gated `scenarios/intercom-roundtrip.mjs`.

billed E2E 已端到端验证：父 SendMessage → `turn/start`、运行中 mid-turn `turn/steer` 被接受、助手 `"READY"` 经**内存** bus loopback 回流到父。**intercom** adapter 的 wire（send-ref threading——父应答闸门关联所依赖——与逐条 claim）由 Redis-gated 的 `scenarios/intercom-roundtrip.mjs` 验证。

## Not done (seams kept) / 未做（留接缝）

- ACP driver — disqualified by the source-verified info-loss probe (ADR-027); the `CodexDriver` seam is kept.
- managed-agents-api as a third relationship driver — future.
- Human co-drive (remote-control `--remote` shared session) — future bus/relationship addition.

- ACP driver——被 source 实测的信息丢失探针淘汰（ADR-027）；`CodexDriver` 接缝保留。
- managed-agents-api 作第三种 relationship driver——未来。
- 人类共驾（remote-control `--remote` 共享会话）——未来 bus/relationship 新增。
