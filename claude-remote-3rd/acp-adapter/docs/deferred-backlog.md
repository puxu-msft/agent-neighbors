# Deferred backlog — claude-acp / 推迟待办

The single registry of **optional follow-ups, future features, and per-feature deferred sub-items** — recorded for a future decision rather than fixed now. Nothing here is must-fix or blocking; each is a conscious trade-off or a scoped-out slice with a pointer to where its detail lives.

**可选跟进项、未来特性、以及各特性推迟子项**的单一登记处——记录下来供未来决策，而非现在就修。这里没有任何必修项或阻塞项；每一条都是一次有意的取舍、或一块划出范围的切片，并附指向其细节所在的指针。

Relationship to the siblings: [`ROADMAP.md`](ROADMAP.md) *Next* holds the **committed** remaining v2 work (governance tiers); this file holds the **optional/future/sub-item** tail. The per-feature design docs (linked per entry) are authoritative for detail. User-facing "what the shipped product does not do" caveats live in the [`README`](../README.md) *Known limitations* list.

与姊妹文档的关系：[`ROADMAP.md`](ROADMAP.md) 的*下一步*装的是**已承诺**的 v2 余量（治理层）；本文件装的是**可选/未来/子项**的尾巴。各特性设计文档（每条附链接）是细节的权威。面向用户的「已交付产品不做什么」的告诫在 [`README`](../README.md) 的*已知限制*清单里。

## Optional follow-ups (post-v1 fidelity review) / 可选跟进项（v1 后保真度复审）

Surfaced by adversarial review during the post-v1 fidelity work; each is low-stakes.

由 v1 后保真度工作中的对抗复审浮现；每条都低风险。

- **`subagentParents` map eviction (gap-5).** The parent-Task→{agentType,taskId} map in `src/reducer/state.ts` is never evicted within a session (one tiny entry per Task spawn, bounded by spawn count). Could delete on the Task `tool_result`, mirroring `toolUseCache`. Pure hygiene, no correctness impact.
- **`assertCoherentNeutralFrame` strengthening (`test/neutral-compat.test.ts`).** The shared helper positively asserts expected native fields exist but does not assert the *absence* of unexpected top-level fields, so its `_meta`-leak protection is weaker than its comment implies. The gap-5 case has an explicit no-top-level-leak assertion the general helper could adopt. (Leaks are currently impossible by construction — frame builders group everything under `_meta`.)
- **Multi-block Bash ```console fencing (Stage 3.2).** `resultContentBlocks` fences each Bash text block separately; no fixture covers a multi-block Bash result, so whether the stock wraps once is unverified. Disclosed in the code comment; revisit if such a capture appears.
- **Nested-subagent ancestry (gap-5).** `_meta.claudeCode.subagent.parentToolUseId` points one level up, not a full chain — a subagent spawning a subagent tags only its immediate parent. No nested fixture exists; revisit if multi-level attribution is needed.
- *(Resolved 2026-06-25)* **`enhanced.version` bump policy** — adopted: `version` increments on any additive `_meta.claudeCode` schema change (per-feature flags negotiate individual features; `version` pins the schema whole). Bumped `1 → 2` for the `content` (3.1) + native ContentBlocks (3.2) + `subagent` (gap-5) accretion (`src/meta.ts`). Kept here as the decision record.

- **`subagentParents` map 驱逐（gap-5）。** `src/reducer/state.ts` 里 parent-Task→{agentType,taskId} 的 map 在会话内从不驱逐（每次 Task spawn 一个极小条目，受 spawn 次数限界）。可在 Task `tool_result` 时删除，与 `toolUseCache` 对齐。纯清洁化，无正确性影响。
- **`assertCoherentNeutralFrame` 加固（`test/neutral-compat.test.ts`）。** 共享 helper 只正向断言预期原生字段存在，不断言意外顶层字段的*缺失*，故其 `_meta` 泄漏保护弱于注释所称。gap-5 那处有显式的「无顶层泄漏」断言，通用 helper 可采纳。（当前泄漏在构造上不可能——帧构造器把一切归到 `_meta` 之下。）
- **多块 Bash ```console 围栏（Stage 3.2）。** `resultContentBlocks` 对每个 Bash 文本块单独围栏；无 fixture 覆盖多块 Bash 结果，故官方是否只包一次未经验证。已在代码注释披露；若出现此类捕获再议。
- **嵌套子智能体祖先链（gap-5）。** `_meta.claudeCode.subagent.parentToolUseId` 只指向上一层、非完整链——一个子智能体再 spawn 子智能体时只标记其直接父级。无嵌套 fixture；若需多层归属再议。
- *(已解决 2026-06-25)* **`enhanced.version` 递增策略**——采纳：`version` 在任何对 `_meta.claudeCode` schema 的加性改动时递增（per-feature flag 协商单个特性；`version` 整体钉住 schema）。为 `content` (3.1) + 原生 ContentBlocks (3.2) + `subagent` (gap-5) 的累积从 `1 → 2`（`src/meta.ts`）。留此作决策记录。

## Deferred sub-items of shipped features / 已交付特性的推迟子项

Each shipped feature landed with a documented tail; detail lives in the linked design doc.

每个已交付特性都带一条有文档记录的尾巴；细节在所链接的设计文档里。

- **Rewind: file-state rewind (`rewindFiles`) — gap-8 Phase 4.** Needs `enableFileCheckpointing` + a live `Query` + a user-message uuid the assistant-keyed map doesn't hold. Conversation rewind shipped; file-state rewind did not. See [`rewind-fork/as-built.md`](rewind-fork/as-built.md) *Deferred*.
- **Rewind: stock-parity load-replay golden.** Our `reduce` vs stock `toAcpNotifications` on a load-replay — a gated/maintainer capture, not in CI. See [`rewind-fork/as-built.md`](rewind-fork/as-built.md).
- **Managed-Agents remaining seams.** Full `loadSession` history replay over MA, `agent.thinking` carrier, and live-verifying the deny-resume path. Detail lives in [`overview-plan.md`](overview-plan.md) *Drivers* + [`managed-agents-and-acp.md`](managed-agents-and-acp.md).
- **Governance telemetry deferred slices.** Multi-tenant RBAC · in-process aggregation · dashboard · gRPC OTLP. See [`governance/design.md`](governance/design.md) *Deferred*.
- **Form-B shim deferred follow-ups.** See [`form-b-shim/plan.md`](form-b-shim/plan.md) *Deferred follow-ups*.
- **Server mode deferred (goal-internal, not this feature).** See [`ws-http-server/design.md`](ws-http-server/design.md) *Deferred*.

- **rewind：文件状态 rewind（`rewindFiles`）——gap-8 Phase 4。** 需 `enableFileCheckpointing` + 一个活的 `Query` + 一个 assistant-keyed map 不持有的用户消息 uuid。对话 rewind 已交付、文件状态 rewind 未。见 [`rewind-fork/as-built.md`](rewind-fork/as-built.md) 的*Deferred*。
- **rewind：stock-parity load-replay golden。** 我们的 `reduce` 对比官方 `toAcpNotifications` 在一次 load-replay 上——门控/维护者捕获，不进 CI。见 [`rewind-fork/as-built.md`](rewind-fork/as-built.md)。
- **Managed-Agents 余留接缝。** MA 上完整 `loadSession` 历史回放、`agent.thinking` 载体、以及 deny-resume 路径的线上验证。细节在 [`overview-plan.md`](overview-plan.md) 的*Drivers* + [`managed-agents-and-acp.md`](managed-agents-and-acp.md)。
- **治理遥测推迟切片。** 多租户 RBAC · 进程内聚合 · 仪表盘 · gRPC OTLP。见 [`governance/design.md`](governance/design.md) 的*Deferred*。
- **Form-B shim 推迟跟进项。** 见 [`form-b-shim/plan.md`](form-b-shim/plan.md) 的*Deferred follow-ups*。
- **服务器模式推迟项（目标内、本次不做）。** 见 [`ws-http-server/design.md`](ws-http-server/design.md) 的*Deferred*。

## Future features / 未来特性

### Stock-compatible output mode (`CLAUDE_ACP_STOCK_COMPAT`, opt-in) / stock 兼容输出模式（选择性开启）

An opt-in mode that makes the agent's wire output **maximally compatible with the public stock `@agentclientprotocol/claude-agent-acp`**, for clients/tooling built against that adapter rather than our fork's richer schema. The fork deliberately diverges to be *more* faithful to Claude; this mode trades that richness for drop-in parity. Candidate behaviors to flip back to stock shapes when enabled:

一个选择性开启的模式，让智能体的线上输出**与公开的官方 `@agentclientprotocol/claude-agent-acp` 最大程度兼容**，服务于面向那个适配器（而非我们 fork 的更丰富 schema）构建的客户端/工具。fork 有意偏离以对 Claude *更*忠实；此模式以那份丰富换取即插即用的对齐。启用时候选回退到官方形状的行为：

- **`_meta.claudeCode` keys:** emit the stock's flat `parentToolUseId` and `toolResponse` instead of our grouped `subagent` / `content` objects.
- **Native blocks:** suppress the fork-only divergent blocks — web-fetch → one-line `text` (not the `resource` enhancement); keep image parity (the stock already emits it).
- **Tool presentation:** match stock titles/content — Task title `"Task"` (not the generic-fallback `"Agent"`), Bash `"Terminal"` + the `description` content block, etc.
- **Extra channels:** optionally suppress the `_claude/event` notifications + the gated event chunks the stock never emits.

- **`_meta.claudeCode` 键：** 发官方那种扁平的 `parentToolUseId` 与 `toolResponse`，而非我们分组的 `subagent` / `content` 对象。
- **原生块：** 抑制 fork 专有的偏离块——web-fetch → 单行 `text`（而非 `resource` 增强）；保留图片对齐（官方本就发）。
- **工具呈现：** 匹配官方标题/内容——Task 标题 `"Task"`（而非通用回落的 `"Agent"`）、Bash `"Terminal"` + `description` 内容块等。
- **额外通道：** 可选地抑制官方从不发的 `_claude/event` 通知 + 门控事件 chunk。

Open questions: per-divergence granularity vs one master toggle; whether to keep `rawOutput`/usage fidelity (pure-additive, harmless) even in compat mode; how it interacts with `enhanced.*` capability advertisement (likely advertise nothing when on). Needs its own design pass + a parity test asserting the compat output matches the stock golden frames byte-for-projection.

开放问题：逐偏离粒度 vs 一个总开关；compat 模式下是否保留 `rawOutput`/用量保真（纯加性、无害）；它与 `enhanced.*` 能力通告如何交互（开启时很可能什么都不通告）。需要自己的设计 pass + 一个断言 compat 输出按投影匹配官方 golden 帧（byte-for-projection）的对齐测试。

## E2E — deferred real-claude n=1 proofs (from the Gate A/B consolidation) / E2E — 退役场景时未 billed 重跑的 real-claude n=1 证明

When `scenarios/{dc-smoke,shim-e2e,steer-de-gate}` were absorbed into the staged `bun test` gates, their ADAPTER LOGIC moved to deterministic coverage (Gate A/B free stages + unit tests), but three narrow real-`claude` behavioral proofs were **not** re-run as billed gates — a conscious trade-off (deterministic coverage is sufficient; re-adding them would be low-value billed tests of the kind this consolidation removed). Recorded here so they are deferred, not silently dropped; extract if a real regression ever suggests one is needed:

- **Real claude honoring `interrupt()`** — Gate A's cancel stage proves the adapter's `session/cancel → interrupt → cancelled` wiring deterministically (HANG oracle); it does not prove a real `claude` actually delivers/settles on interrupt (dc-smoke's turn-2 did, billed).
- **The below-SDK tap on a real `claude` stream** — Gate A's shim-on stage taps the deterministic oracle; the byte flow is claude-agnostic and byte-exact-unit-covered (shim-decode/shim-tap), so the residual (real claude's actual framing through the tap) is small (shim-e2e's billed "pong" did it).
- **steer-de-gate branch B — real atomic-turn FIFO behavior** — `consumer.test.ts` covers the consumer's interleave/settlement LOGIC deterministically (turn-2 pushed after turn-1 settled), and billed steering accepts a FIFO branch, but nothing specifically drives the real-claude fact that an atomic mid-turn 2nd (non-tool) prompt sequences FIFO instead of merging.

以上三项是「适配器逻辑已确定性覆盖」而非「真 claude 行为仍被 billed 门证」；刻意不加回低价值 billed 测试，如需再从此提取。
