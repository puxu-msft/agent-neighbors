# Multi-stage implementation plan — enhanced ACP agent (v1) → server/governance (v2) / 多阶段实施计划：增强版 ACP agent（v1）→ 服务端/治理（v2）

Drives [`overview-spec.md`](overview-spec.md). TDD throughout (tests/fixtures first; ≥80% coverage), conventional commits, **per-stage commit** (pathspec-scoped — shared repo). Golden fixtures from real captures (`proto-sniff --jsonl`).

驱动 [`overview-spec.md`](overview-spec.md)。全程 TDD（先写测试/fixture；覆盖率 ≥80%），conventional commits，**每阶段提交**（pathspec 限定——共享仓库）。Golden fixture 来自真实捕获（`proto-sniff --jsonl`）。

This document is the **per-stage implementation plan (the "how")**. For milestone status see [`ROADMAP.md`](ROADMAP.md); for dated history see [`CHANGELOG.md`](CHANGELOG.md); for optional follow-ups / future features see [`deferred-backlog.md`](deferred-backlog.md).

本文是 **per-stage 实现计划（the "how"）**。里程碑状态见 [`ROADMAP.md`](ROADMAP.md)；带日期的历史见 [`CHANGELOG.md`](CHANGELOG.md)；可选跟进项/未来特性见 [`deferred-backlog.md`](deferred-backlog.md)。

## MVP cut (decided) / MVP 范围（已决定）

**v1 = "the faithful adapter."** One crisp, low-risk, PoC-validated product: a **forked**, strictly more-faithful ACP Claude agent (stdio) with rich usage/cost + low-risk fidelity gaps, a **reference client helper** that *renders* the `_meta` (so the enrichment is provably consumed, not write-only), neutral-client (Zed) graceful degradation, and packaging. **Stages 0–3 + 8.**

**v1 =「忠实适配器」。** 一个清晰、低风险、经 PoC 验证的产品：一个 **fork 出来的**、严格更忠实的 ACP Claude agent（stdio），带丰富的用量/成本 + 低风险的保真度缺口，一个 **参考 client helper** 来*渲染* `_meta`（从而证明这些增强被真正消费、而非只写不读），中立 client（Zed）的优雅降级，以及打包。**Stages 0–3 + 8。**

**v2 = "the governance gateway / server"** — a *different* product sharing the engine: middleware telemetry/audit, governance (policy/budget/redaction), the Form-B shim, server mode (ACP-over-WS, multi-tenant), and the Managed-Agents/Local-MA drivers. **Stages 4–7**, shipped deliberately, each with its own design pass. Deferred because each carries production-incident risk (multi-tenancy, orphan subprocesses, plaintext-secret audit) and none is needed for the fidelity value prop.

**v2 =「治理网关/服务端」**——一个共享引擎的*另一个*产品：中间件遥测/审计、治理（策略/预算/脱敏）、Form-B shim、服务端模式（ACP-over-WS、多租户），以及 Managed-Agents/Local-MA 驱动。**Stages 4–7**，审慎地交付，每个都有自己的设计过程。之所以推迟，是因为它们各自都带有生产事故风险（多租户、孤儿子进程、明文密钥审计），而保真度价值主张并不需要其中任何一个。

Decisions baked in: **fork** the mapping core (wrap cannot ungate cost); `_meta` consumer = generic + a shipped reference helper; Driver interface **deferred until a 2nd backend is actually built** (v1 is Local-SDK concrete only — no premature abstraction); **runtime = Bun** — v1 ships as a `bunx` package that runs the TypeScript `bin` directly (no build step), tested with `bun test`.

已固化的决策：**fork** 映射核心（wrap 无法解除成本的门控）；`_meta` 消费方 = 通用 + 一个随附的参考 helper；Driver 接口 **推迟到真正构建第二个后端时再做**（v1 只有 Local-SDK 一个具体实现——不做过早抽象）；**运行时 = Bun**——v1 作为一个 `bunx` 包发布，直接运行 TypeScript 的 `bin`（无构建步骤），用 `bun test` 测试。

Legend: **D**=deliverable · **A**=approach · **X**=exit criteria · **R**=risk/gate.

图例：**D**=deliverable（交付物）· **A**=approach（方法）· **X**=exit criteria（退出条件）· **R**=risk/gate（风险/门禁）。

---

# v1 — the faithful adapter / v1——忠实适配器

## Stage 0 — scaffold & harness  *(foundation)* / 脚手架与测试框架（基础）
- **D**: TS project under `claude-remote-3rd/acp-adapter/` (`src/`, `test/`, bunfig.toml, lint, `bun test`), deps (`@agentclientprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `zod`); promote `poc/acp-client.mjs` into a reusable **test ACP client**; a **`proto-sniff --jsonl` fixture corpus** (incl. a **tool-using** capture — see Stage 1 R); CI-style `bun test`.
- **A**: copy the stock adapter's tsconfig/eslint conventions onto a Bun toolchain (`bun test`); vendor nothing.
- **X**: `tsc --noEmit` clean + a smoke test (spawn a no-op agent on Bun, ACP `initialize` handshake) green.
- **R**: none. Pure setup.

- **D**：`claude-remote-3rd/acp-adapter/` 下的 TS 项目（`src/`、`test/`、bunfig.toml、lint、`bun test`），依赖（`@agentclientprotocol/sdk`、`@anthropic-ai/claude-agent-sdk`、`zod`）；把 `poc/acp-client.mjs` 提升为可复用的 **测试 ACP client**；一份 **`proto-sniff --jsonl` fixture 语料库**（含一个 **用到工具** 的捕获——见 Stage 1 的 R）；CI 风格的 `bun test`。
- **A**：把 stock adapter 的 tsconfig/eslint 约定搬到 Bun 工具链（`bun test`）上；不 vendor 任何东西。
- **X**：`tsc --noEmit` 干净 + 一个冒烟测试（在 Bun 上 spawn 一个空操作 agent，跑通 ACP `initialize` 握手）通过。
- **R**：无。纯粹的搭建工作。

## Stage 1 — fork the mapping core (decided) + baseline parity / fork 映射核心（已决定）+ 基线对齐
- **D**: a working ACP **agent** (stdio) that equals stock *behavior*, built by **forking** the stock mapping core (`runConsumer` + `toAcpNotifications` + `tools.ts` — the only part we own; the rest of the 4633-line adapter is not needed). Plus the `_meta`-root capability block (enhanced flags `false` initially). An ADR records **fork** (not "recommend wrap").
- **A**: model the core as a **deterministic reducer** `(state, sdkMessage) → (state', acpFrames[])` — pure (no I/O, replayable) but with **named per-session state** (streamed-vs-consolidated dedup buffer, usage accumulator, `messageIdToUuid`, tool-use→result correlation). Per-type handlers are pure functions of `(message, state)`, not stateless maps. **Capture a tool-using turn** (e.g. a `Read`/`Bash` prompt) so the control-plane (`can_use_tool`→`request_permission`) is in the corpus — the PoC never exercised it.
- **X**: golden test — recorded SDK streams (incl. the tool-using one) reproduce stock-equivalent ACP **frame sequence/types/key-fields** (behavioral oracle, not bytes); permission round-trip mapped.
- **R**: the reducer's dedup/correlation state is the subtle part — fixtures must cover streamed + consolidated + subagent + tool-result-across-messages.

- **D**：一个可用的 ACP **agent**（stdio），在*行为*上等同 stock，通过 **fork** stock 映射核心（`runConsumer` + `toAcpNotifications` + `tools.ts`——这是我们唯一拥有的部分；那个 4633 行 adapter 的其余部分都不需要）构建。外加 `_meta` 根上的 capability 块（增强 flag 初始为 `false`）。一份 ADR 记录 **fork**（而非「recommend wrap」）。
- **A**：把核心建模为一个 **确定性 reducer** `(state, sdkMessage) → (state', acpFrames[])`——纯函数（无 I/O、可重放），但带有 **命名的 per-session 状态**（streamed-vs-consolidated 去重缓冲、用量累加器、`messageIdToUuid`、tool-use→result 关联）。按类型分派的 handler 是 `(message, state)` 的纯函数，而非无状态映射。**捕获一个用到工具的 turn**（例如一个 `Read`/`Bash` 提示），让控制面（`can_use_tool`→`request_permission`）进入语料库——PoC 从未触发过它。
- **X**：golden 测试——录制的 SDK 流（含用到工具的那个）重现出与 stock 等价的 ACP **帧序列/类型/关键字段**（行为 oracle，而非字节）；权限往返被映射。
- **R**：reducer 的去重/关联状态是微妙之处——fixture 必须覆盖 streamed + consolidated + subagent + 跨消息的 tool-result。

## Stage 2 — fidelity: rich usage & cost  *(headline; fork-enabled)* / 保真度：丰富的用量与成本（重点；fork 才可能）
- **D**: gaps **1,3** (+ the streaming slice of 2) — **ungate + incrementalize cost** (only possible now that we fork), per-model `modelUsage`, and the *streaming* cache breakdown, via the `_meta` usage schema (mid-stream tokens vs turn-final vector — see [`enrichment-encoding.md`](enrichment-encoding.md)). Keep neutral `used`/`size`/`cost` correct. **A reference helper renders it.**
- **A**: consume `result`/stream usage (PoC view 3 fields); emit per spec §4. Note: the *turn-total* cache split already reaches neutral clients via the prompt response — so target the streaming + per-model + cost-ungating, not the turn-total split.
- **X**: golden test asserts the usage `_meta`; cost present on turns the stock would drop; **the reference client renders cost/cache** (proves not write-only); neutral fields unchanged.
- **R**: low — fields PoC-confirmed; the value is real only if a consumer renders it (hence the helper).

- **D**：缺口 **1,3**（+ 缺口 2 中 streaming 的那一片）——**解除门控 + 增量化成本**（只有 fork 之后才可能），per-model 的 `modelUsage`，以及*流式*的缓存拆分，经由 `_meta` 用量 schema（mid-stream tokens 对比 turn-final 向量——见 [`enrichment-encoding.md`](enrichment-encoding.md)）。保持中立的 `used`/`size`/`cost` 正确。**一个参考 helper 渲染它。**
- **A**：消费 `result`/流式用量（PoC 已看到 3 个字段）；按 spec §4 发出。注意：*turn-total* 的缓存拆分已经通过 prompt 响应到达中立 client——所以目标是 streaming + per-model + 解除成本门控，而不是 turn-total 拆分。
- **X**：golden 测试断言用量 `_meta`；在 stock 会丢弃的 turn 上出现成本；**参考 client 渲染成本/缓存**（证明不是只写不读）；中立字段不变。
- **R**：低——字段已 PoC 确认；只有当一个消费方渲染它时价值才真实（因此有这个 helper）。

## Stage 3 — fidelity: events, tools, data-loss  *(low-risk, additive)* / 保真度：事件、工具、数据丢失（低风险、增量式）
- **D**: gaps **4,6,7,10,11** — surface dropped `system` subtypes (`_meta` event + a *gated* chunk for user-relevant: `notification`/`mirror_error`/`rate_limit`), `delete`/`move` ToolKinds (native fix, fork-enabled), structured content blocks, `mirror_error` data-loss warning. **Defer** gap 5 (subagent nesting) and gap 8 (rewind/fork-by-message) to **v1.1** (the fiddly ones); gap 9 is `[?]` (verify local-wire presence first).
- **A**: extend the reducer's per-type handlers; one sub-task + fixtures per gap.
- **X**: per-gap golden tests; data-loss surfaced; neutral client still coherent (no spam — chunk gating verified).
- **R**: content-block structuring is the fiddly part — fixture-driven.

- **D**：缺口 **4,6,7,10,11**——暴露被丢弃的 `system` 子类型（`_meta` event + 一个对用户相关内容*受门控*的 chunk：`notification`/`mirror_error`/`rate_limit`）、`delete`/`move` ToolKind（原生修复，fork 才可能）、结构化内容块、`mirror_error` 数据丢失警告。把缺口 5（subagent 嵌套）和缺口 8（rewind/按消息 fork）**推迟**到 **v1.1**（那些琐碎的）；缺口 9 是 `[?]`（先验证 local-wire 是否存在）。
- **A**：扩展 reducer 的按类型 handler；每个缺口一个子任务 + fixture。
- **X**：每个缺口的 golden 测试；数据丢失被暴露；中立 client 仍连贯（无刷屏——chunk 门控已验证）。
- **R**：内容块的结构化是琐碎之处——由 fixture 驱动。

## Stage 8 (v1 close) — compat, reference helper, release / 兼容、参考 helper、发布
- **D**: neutral-client compat (drive under **Zed**, zero `_meta` awareness); a **published typed reference client helper** that decodes `_meta` (the concrete consumer, generic per the decision); drift test suite (golden vs each `claude` build) + a **runtime build-version detector**; docs (README/usage/`_meta` schema) ; packaging (Bun bin `claude-acp`, run via `bunx`); license/NOTICE (fork of Apache-2.0).
- **A**: CI; the helper is a v1 deliverable, not an afterthought.
- **X**: works in Zed unchanged; the reference helper renders usage/events; drift suite green; `bunx claude-acp` runs.
- **R**: upstream/protocol drift is a **standing tax** of forking — the drift suite + version detector are the guard; budget ongoing re-verification.

- **D**：中立 client 兼容性（在 **Zed** 下驱动，零 `_meta` 感知）；一个 **发布的、带类型的参考 client helper**，解码 `_meta`（那个具体消费方，按决策保持通用）；漂移测试套件（golden 对比每个 `claude` build）+ 一个 **运行时 build 版本探测器**；文档（README/用法/`_meta` schema）；打包（Bun bin `claude-acp`，经 `bunx` 运行）；license/NOTICE（Apache-2.0 的 fork）。
- **A**：CI；这个 helper 是 v1 的交付物，不是事后补丁。
- **X**：在 Zed 中不改就能用；参考 helper 渲染用量/事件；漂移套件通过；`bunx claude-acp` 能运行。
- **R**：上游/协议漂移是 fork 的一项 **长期税负**——漂移套件 + 版本探测器是护栏；为持续的再验证留出预算。

---

# v2 — governance gateway / server  *(deferred; each needs its own design pass)* / v2——治理网关/服务端（已推迟；每个都需自己的设计过程）

> Shares the v1 engine but is a distinct operator product. **Do not start until v1 ships.** Security note: **redaction must land with/before any persistent sink** (audit/telemetry) — never a stage of plaintext-secret audit. Config must split **client-overridable** (model/effort) vs **operator-locked** (policy/budget/audit/redaction/shim); per-session `_meta` overrides only the former (else a tenant escapes its own policy).

> 共享 v1 引擎，但是一个独立的运维方产品。**在 v1 交付前不要开始。** 安全提示：**脱敏必须与任何持久化 sink（审计/遥测）同时或在其之前落地**——绝不能出现一个存明文密钥的审计阶段。配置必须区分 **client 可覆盖**（model/effort）与 **operator 锁定**（策略/预算/审计/脱敏/shim）；per-session 的 `_meta` 只能覆盖前者（否则一个租户就逃出了自己的策略）。

## Stage 4 — middleware pipeline + telemetry/audit / 中间件流水线 + 遥测/审计
- **D**: ordered pluggable middleware over every frame + control callback; telemetry sink (file/OTEL/HTTP, TLS/auth) + append-only/hash-chained audit (at-rest protection), gap 12.
- **A/X/R**: generalize `proto-sniff`'s loop into typed stages; **redaction active before audit** (fail-closed for audit); set an explicit per-chunk overhead budget and measure it (no "negligible" by assertion); debug tracing zero-cost when off. Telemetry/audit record schemas **versioned**.

- **D**：在每一帧 + 控制回调之上、有序的可插拔中间件；遥测 sink（file/OTEL/HTTP，TLS/auth）+ append-only/哈希链式审计（静态保护），缺口 12。
- **A/X/R**：把 `proto-sniff` 的循环泛化为带类型的阶段；**脱敏在审计之前生效**（审计 fail-closed）；设定一个明确的 per-chunk 开销预算并测量它（不靠断言说「可忽略」）；调试 tracing 关闭时零成本。遥测/审计的记录 schema **带版本**。

## Stage 5 — governance: permission policy, budget, redaction / 治理：权限策略、预算、脱敏
- **D/A/X/R**: policy over `request_permission` (matchers, path sandbox, secret-scrub via `updatedInput`, offer **`reject_always`**, auto-decide); per-session/user budget (cost cap → `interrupt` + typed deny); redaction/DLP. Must not deadlock the permission round-trip; preserve `cancelled` outcome. (Requires the tool-using fixtures from Stage 1.)

- **D/A/X/R**：在 `request_permission` 之上的策略（matcher、路径沙箱、经 `updatedInput` 的密钥擦除、提供 **`reject_always`**、自动裁决）；per-session/user 预算（成本上限 → `interrupt` + 带类型的拒绝）；脱敏/DLP。不得让权限往返死锁；保留 `cancelled` 结果。（需要 Stage 1 的用到工具的 fixture。）

## Stage 6 — Form-B shim integration — SHIPPED (2026-07-08) / Form-B shim 集成
- **D/A/X/R**: ship the `CLAUDE_CODE_EXECUTABLE` stream-json tap (productized `proto-sniff`, `CLAUDE_ACP_SHIM=on`) for below-SDK depth + governing a *stock* adapter. Version-gated; fail-open passthrough on unknown frames (needs the Stage-8 build-version detector).
- **SHIPPED (2026-07-08)** — both wirings land: the **hybrid** in-process tap (`CLAUDE_ACP_SHIM=on` installs it as the SDK's `spawnClaudeCodeProcess` seam — no extra process) and the **standalone bin** (`bin/claude-acp-shim` via `CLAUDE_CODE_EXECUTABLE`, taps out-of-process). Byte-exact passthrough decoupled from decode (fail-open, tested); content capture default-OFF with a loud opt-in (`CLAUDE_ACP_SHIM_CAPTURE=frames`); secure `0600` JSONL sink + bounded rotation ring + in-memory ring; operator-locked config (strip present as a forward contract); orphan-reaping + graceful stdin-EOF teardown. Enforce-ready seams (`intercept.ts`) left for Stage 5. Representative commits: pure core `f3017c8`..`7555cde` · sinks `dac49f8`..`cc46bb4` · fake-claude `58af9b4` · tap+bin `85643db` `9e6448f` `3ffc53b` · Phase-0 teardown probe `e6f298f` · hybrid `be65dc0` `054cb28` · E2E gate `4f298dc`. Design-of-record: [`form-b-shim/design.md`](form-b-shim/design.md) (with as-built banner); phased plan + as-built: [`form-b-shim/plan.md`](form-b-shim/plan.md). Proven **deterministically (free)** by Gate A's `CLAUDE_ACP_SHIM=on` stage in [`../test/smoke.test.ts`](../test/smoke.test.ts) — the tap is claude-agnostic byte flow, so a faked turn asserts the below-SDK anchor frame in the JSONL sink + `end_turn`; the passthrough tap itself is separately covered by [`../test/dist-smoke.test.ts`](../test/dist-smoke.test.ts) + [`../test/shim-main.test.ts`](../test/shim-main.test.ts).

- **D/A/X/R**：交付 `CLAUDE_CODE_EXECUTABLE` stream-json tap（产品化的 `proto-sniff`，`CLAUDE_ACP_SHIM=on`），用于 SDK 之下的深度 + 治理一个 *stock* adapter。带版本门控；对未知帧 fail-open 透传（需要 Stage-8 的 build 版本探测器）。
- **SHIPPED (2026-07-08)**——两种接线都落地：**混合式** 进程内 tap（`CLAUDE_ACP_SHIM=on` 把它作为 SDK 的 `spawnClaudeCodeProcess` 接缝装上——无额外进程），以及 **独立 bin**（`bin/claude-acp-shim` 经 `CLAUDE_CODE_EXECUTABLE`，进程外 tap）。字节精确的透传与解码解耦（fail-open，已测试）；内容捕获默认关闭，带一个显眼的显式开启项（`CLAUDE_ACP_SHIM_CAPTURE=frames`）；安全的 `0600` JSONL sink + 有界的轮转 ring + 内存 ring；operator 锁定的配置（strip 作为一个前向契约存在）；孤儿回收 + 优雅的 stdin-EOF 拆卸。可执行强制的接缝（`intercept.ts`）留给 Stage 5。代表性提交：pure core `f3017c8`..`7555cde` · sinks `dac49f8`..`cc46bb4` · fake-claude `58af9b4` · tap+bin `85643db` `9e6448f` `3ffc53b` · Phase-0 teardown probe `e6f298f` · hybrid `be65dc0` `054cb28` · E2E gate `4f298dc`。设计存档：[`form-b-shim/design.md`](form-b-shim/design.md)（带 as-built banner）；分阶段计划 + as-built：[`form-b-shim/plan.md`](form-b-shim/plan.md)。由 Gate A 的 `CLAUDE_ACP_SHIM=on` 阶段在 [`../test/smoke.test.ts`](../test/smoke.test.ts) 中**确定性（免费）**证明——tap 是与 claude 无关的字节流，故一次伪造回合即可断言 JSONL sink 中的 below-SDK 锚点帧 + `end_turn`；透传 tap 本身另由 [`../test/dist-smoke.test.ts`](../test/dist-smoke.test.ts) + [`../test/shim-main.test.ts`](../test/shim-main.test.ts) 覆盖。

## Stage 7 — server mode (ACP-over-WebSocket) — SHIPPED (2026-07-07) / 服务端模式（ACP-over-WebSocket）
- **D/A/X/R**: `CLAUDE_ACP_MODE=server`; ACP over WS/HTTP, session pool, auth/tenancy, isolation. **Underspecified as one stage** — needs its own design: concurrency/subprocess-fan-out ceiling, **orphan-subprocess reaping on WS disconnect** (a known WSL failure mode — see neighbors exit-on-disconnect), backpressure (per-tenant WS buffers), resource caps, token validation/rotation.
- **SHIPPED (2026-07-07)** — the "own design doc" was written and the feature landed in Phases 1–4 on `main`: stdio/ws/http transport parity + bearer auth + per-session isolation + cross-connection session registry (single-owner + spawn ceiling + idle eviction) + reconnect. Design-of-record: [`ws-http-server/design.md`](ws-http-server/design.md); authoritative as-built: [`ws-http-server/plan.md`](ws-http-server/plan.md) §7.

- **D/A/X/R**：`CLAUDE_ACP_MODE=server`；ACP over WS/HTTP，session 池，auth/租户，隔离。**作为单个阶段规格不足**——需要自己的设计：并发/子进程 fan-out 上限、**WS 断开时的孤儿子进程回收**（一个已知的 WSL 失败模式——见 neighbors 的 exit-on-disconnect）、背压（per-tenant WS 缓冲）、资源上限、token 校验/轮换。
- **SHIPPED (2026-07-07)**——「自己的设计文档」已写就，特性在 `main` 上分 Phases 1–4 落地：stdio/ws/http 传输对齐 + bearer auth + per-session 隔离 + 跨连接的 session registry（单一 owner + spawn 上限 + 空闲驱逐）+ 重连。设计存档：[`ws-http-server/design.md`](ws-http-server/design.md)；权威 as-built：[`ws-http-server/plan.md`](ws-http-server/plan.md) §7。

## Drivers (Managed-Agents / Local-MA) — SHIPPED (2026-06-30) / 驱动（Managed-Agents / Local-MA）
The pluggable `Driver` interface was derived from a 2nd working backend (not designed up front) and now ships: `LocalSdkDriver` ([`../src/driver/local-sdk.ts`](../src/driver/local-sdk.ts)) + `ManagedAgentsDriver` ([`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts)), selected by `CLAUDE_ACP_BACKEND` ([`../src/driver/config.ts`](../src/driver/config.ts)). The Local-SDK callback-permission vs MA async `requires_action` signature mismatch was reconciled by a shared `ResolvePermission` (the existing `createCanUseTool`, reused — no duplicated permission mapping): the local driver passes it to the SDK `canUseTool`; the MA driver invokes it out-of-band on `requires_action` and replies with `user.tool_confirmation` (fail-closed when an input rewrite can't ride MA's `user.tool_confirmation`). Custom (client-implemented) tools ride the same gate via `agent.custom_tool_use` → a client-tool registry/executor ([`../src/driver/client-tools.ts`](../src/driver/client-tools.ts)) → `user.custom_tool_result`. The required permission/custom-tool control plane was the part `managed-agents-api` had descoped in its PoC and is now built there too. Form C analysis + realized-status: [`managed-agents-and-acp.md`](managed-agents-and-acp.md). 3-deep E2E: **Gate B** [`../test/ma-e2e.test.ts`](../test/ma-e2e.test.ts) (free fake-claude full-stack stage + `RC_E2E_BILL=1` real-claude tail).

可插拔的 `Driver` 接口是从第二个可用后端里推导出来的（并非提前设计），现已交付：`LocalSdkDriver`（[`../src/driver/local-sdk.ts`](../src/driver/local-sdk.ts)）+ `ManagedAgentsDriver`（[`../src/driver/managed-agents.ts`](../src/driver/managed-agents.ts)），由 `CLAUDE_ACP_BACKEND`（[`../src/driver/config.ts`](../src/driver/config.ts)）选择。Local-SDK 的回调式权限与 MA 的异步 `requires_action` 之间的签名不匹配，由一个共享的 `ResolvePermission`（复用既有的 `createCanUseTool`——无重复的权限映射）调和：local driver 把它传给 SDK 的 `canUseTool`；MA driver 在 `requires_action` 时带外调用它并用 `user.tool_confirmation` 回复（当一次输入改写无法搭上 MA 的 `user.tool_confirmation` 时 fail-closed）。自定义（client 实现）工具经由 `agent.custom_tool_use` → 一个 client-tool 注册表/执行器（[`../src/driver/client-tools.ts`](../src/driver/client-tools.ts)）→ `user.custom_tool_result` 走同一道门。这个必需的权限/自定义工具控制面正是 `managed-agents-api` 在其 PoC 里裁掉的部分，如今也在那里构建了。Form C 分析 + 落地状态：[`managed-agents-and-acp.md`](managed-agents-and-acp.md)。3 层深的 E2E：**Gate B** [`../test/ma-e2e.test.ts`](../test/ma-e2e.test.ts)（免费的 fake-claude 全栈阶段 + `RC_E2E_BILL=1` 真 claude 尾）。

The ACP client's fs capability is wired end-to-end as curated `editor_read_file`/`editor_write_file` tools ([`../src/driver/acp-client-tools.ts`](../src/driver/acp-client-tools.ts), live-proven). Consuming the ACP client's raw `mcpServers` declaration is **deliberately not done** — see [`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md) ADR-022 (curated capability wrappers, not raw MCP-server passthrough).

ACP client 的 fs capability 被端到端接线为经过精选的 `editor_read_file`/`editor_write_file` 工具（[`../src/driver/acp-client-tools.ts`](../src/driver/acp-client-tools.ts)，已实测）。消费 ACP client 的原始 `mcpServers` 声明是 **有意不做** 的——见 [`../../docs/decisions/2026-06-30-form-c-mcp-scope.md`](../../docs/decisions/2026-06-30-form-c-mcp-scope.md) ADR-022（精选的 capability 包装，而非原始 MCP-server 透传）。

Remaining seams (documented, not blocking): full `loadSession` history replay over MA (`getSessionMessages` returns raw MA events); `agent.thinking` text has no MA-spec carrier; the deny-resume path is fake-verified (allow is live-proven).

剩余接缝（已记录，不阻塞）：MA 之上完整的 `loadSession` 历史回放（`getSessionMessages` 返回原始 MA 事件）；`agent.thinking` 文本在 MA 规格里没有载体；deny-resume 路径是 fake 验证的（allow 已实测证明）。

---

## Sequencing / 排序
- **v1 critical path:** 0 → 1 → 2 → 3 → 8. Stage 2 ships the headline immediately after the fork.
- Each stage: tests/fixtures first → implement → review (code + a focused adversarial pass) → per-stage pathspec commit → update docs if behavior/`_meta` changed.
- v2 starts only after v1 ships; Stage 7 + Drivers each get a design doc first.

- **v1 关键路径：** 0 → 1 → 2 → 3 → 8。Stage 2 在 fork 之后立即交付重点特性。
- 每个阶段：先测试/fixture → 实现 → 复审（代码 + 一次聚焦的对抗性过审）→ 每阶段 pathspec 提交 → 若行为/`_meta` 有变则更新文档。
- v2 只在 v1 交付后开始；Stage 7 + Drivers 各自先有一份设计文档。

## Definition of done / 完成的定义
- **v1:** a forked, strictly-more-faithful ACP Claude **agent** (stdio): ungated/incremental cost + per-model + streaming cache via `_meta`; events / `delete`·`move` / structured content / data-loss warnings; runs under neutral clients unchanged; a **shipped reference helper renders the `_meta`**; golden + e2e + drift coverage ≥80%; `bunx claude-acp`.
- **v2 (later):** governance (policy/budget/redaction) + telemetry/audit + shim + server + MA drivers, each with the security/concurrency model above.

- **v1：** 一个 fork 出来的、严格更忠实的 ACP Claude **agent**（stdio）：经 `_meta` 的解除门控/增量成本 + per-model + 流式缓存；事件 / `delete`·`move` / 结构化内容 / 数据丢失警告；在中立 client 下不改就能运行；一个 **随附的参考 helper 渲染 `_meta`**；golden + e2e + 漂移覆盖率 ≥80%；`bunx claude-acp`。
- **v2（稍后）：** 治理（策略/预算/脱敏）+ 遥测/审计 + shim + 服务端 + MA 驱动，每个都带上面的安全/并发模型。

---

## Backlog & future features — moved / Backlog 与未来特性——已迁走

The optional follow-ups, the future feature (stock-compatible output mode), and the per-feature deferred sub-items have moved to [`deferred-backlog.md`](deferred-backlog.md).

可选跟进项、未来特性（stock 兼容输出模式），以及各特性的推迟子项，已迁入 [`deferred-backlog.md`](deferred-backlog.md)。
