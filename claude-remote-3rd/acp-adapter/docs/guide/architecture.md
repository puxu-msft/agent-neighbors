# Architecture — how it works / 架构——它如何运作

One-line purpose: a digestible "how the pieces fit" map of claude-acp for contributors and advanced operators — the transport-agnostic engine, its swappable driver, the deterministic mapping core, the ordered middleware pipeline, and the cross-cutting concerns that don't fit a straight line — with each concept pointed at where it lives in `src/`. / 一句话目的:面向贡献者与进阶运维的 claude-acp「各部件如何拼合」导览图——传输无关的引擎、可换的 driver、确定性的映射核心、有序的中间件流水线,以及不落在直线上的横切关注点——每个概念都指向它在 `src/` 中的落点。

This page is **conceptual and navigational**, not a code walkthrough: read it to know *which module owns what* before diving in. The authoritative design is [`../overview-design.md`](../overview-design.md) (§Engine shape, §Modularity & observability) and [`../overview-spec.md`](../overview-spec.md) (§2 Architecture, §2a Cross-cutting concerns); this page just makes them navigable against the shipped tree.

本页是**概念性、导航性**的,不是代码走读:读它是为了在深入前知道*哪个模块管什么*。权威设计见 [`../overview-design.md`](../overview-design.md)(§Engine shape、§Modularity & observability)与 [`../overview-spec.md`](../overview-spec.md)(§2 Architecture、§2a Cross-cutting concerns);本页只是把它们对照到已交付的目录树、便于导航。

## The shape in one picture / 一图概览

```mermaid
flowchart LR
  client["ACP client<br/>(editor / fleet)"]
  subgraph engine["engine (transport-agnostic)"]
    direction TB
    fe["front-end<br/>agent (stdio) · server (WS/HTTP)"]
    mw["middleware pipeline<br/>observe · transform · decide"]
    map["mapping core (reducer)<br/>one handler per message type"]
    drv["driver (pluggable)"]
  end
  binary["claude binary"]
  cloud["Managed-Agents /v1/sessions"]
  client <-->|ACP JSON-RPC| fe
  fe --> mw --> map
  map <--> drv
  drv -->|Local-SDK| binary
  drv -->|Managed-Agents| cloud
```

The invariant behind the picture: **the engine core is transport-agnostic and driver-agnostic.** The two front-ends and the two drivers are the only things that change with deployment shape; everything between them — mapping, middleware, session state — is shared. That is the whole reason the split exists (spec §2). / 图背后的不变量:**引擎核心既传输无关、又 driver 无关。** 两个前端与两个 driver 是随部署形态而变的唯一部分;夹在它们之间的一切——映射、中间件、会话状态——都是共享的。这正是分层存在的全部理由(spec §2)。

## 1. The engine and its two front-ends / 引擎与它的两个前端

A **front-end** is a thin transport shell that hands an ACP `Connection` to the engine and otherwise stays out of the way. The engine (session manager + mapping + pipeline + driver) is identical across both; only the wire differs. / **前端**是一层薄薄的传输外壳,把一个 ACP `Connection` 交给引擎、此外不插手。引擎(会话管理器 + 映射 + 流水线 + driver)在两者间完全一致;只有线路不同。

| Front-end | Shape | Lives in |
|---|---|---|
| **agent (stdio)** | one process per editor, NDJSON over stdio — the default ACP local mode | [`../../src/frontend/stdio.ts`](../../src/frontend/stdio.ts) |
| **server (WS/HTTP)** | one long-lived multi-session, multi-client endpoint (ACP-over-WebSocket) | [`../../src/frontend/server.ts`](../../src/frontend/server.ts) + [`../../src/server/`](../../src/server/) |

Both call into the same `createAgent`/session manager; the manager owns per-session state and the turn loop. See [Agent mode](agent-mode.md) and [Server mode](server-mode.md) for the operator-facing detail of each. / 两者都调入同一个 `createAgent`/会话管理器;管理器持有 per-session 状态与轮次循环。各自的运维视角细节见 [Agent mode](agent-mode.md) 与 [Server mode](server-mode.md)。

## 2. The pluggable driver / 可插拔的 driver

The **driver** is *what actually runs a turn*. It is the one seam that swaps local execution for hosted execution, and everything above it (mapping, middleware, session store) is driver-agnostic. All a driver must satisfy is the small `Driver` interface — `runTurn` (yield the internal `SdkMessage` stream the reducer already consumes), `forkSession`, `getSessionMessages`. / **driver** 是*真正跑一轮的东西*。它是把本地执行换成托管执行的唯一接缝,其上的一切(映射、中间件、会话存储)都 driver 无关。driver 只需满足小小的 `Driver` 接口——`runTurn`(产出 reducer 本就消费的内部 `SdkMessage` 流)、`forkSession`、`getSessionMessages`。

| Driver | Runs the turn via | Lives in |
|---|---|---|
| **Local-SDK** (default) | in-process `@anthropic-ai/claude-agent-sdk` → local `claude` binary; optional Form-B shim | [`../../src/driver/local-sdk.ts`](../../src/driver/local-sdk.ts) |
| **Managed-Agents** (Form C) | hosted `/v1/sessions` over HTTP+SSE (an ACP↔MA translator) | [`../../src/driver/managed-agents.ts`](../../src/driver/managed-agents.ts) |

The interface + the shared `ResolvePermission` shape are in [`../../src/driver/types.ts`](../../src/driver/types.ts); backend selection (`CLAUDE_ACP_BACKEND`) resolves in [`../../src/driver/config.ts`](../../src/driver/config.ts). The `Driver` seam was deliberately **derived from a real 2nd backend**, not designed up front (spec §1 non-goals: no premature abstraction). Which driver to pick, and the parity deltas between them, is the whole subject of [Backends](backends.md). / 接口与共享的 `ResolvePermission` 形状在 [`../../src/driver/types.ts`](../../src/driver/types.ts);后端选择(`CLAUDE_ACP_BACKEND`)在 [`../../src/driver/config.ts`](../../src/driver/config.ts) 解析。`Driver` 接缝是**从真正的第二后端里推导出来**的、而非预先设计(spec §1 non-goals:不做过早抽象)。选哪个 driver、以及两者间的 parity 差异,是 [Backends](backends.md) 的完整主题。

## 3. The mapping core (the reducer) / 映射核心(reducer)

This is the heart: **SDK/MA message → ACP `session/update` frames (+ `_meta.claudeCode`)**, one handler per message type. It is a **fork of the stock adapter's mapping** (the official adapter's `toAcpNotifications`), re-derived so it can fix native fields the stock flattens (cost, per-model usage, dropped `system` subtypes). In this tree the mapping is the **reducer**, and the long-lived driver stream is drained through `runConsumer`. / 这是核心:**SDK/MA 消息 → ACP `session/update` 帧(+ `_meta.claudeCode`)**,一种消息类型一个 handler。它是**官方适配器映射的 fork**(官方的 `toAcpNotifications`),经重新推导以修正官方压平掉的原生字段(成本、按模型用量、被丢的 `system` 子类型)。在本目录树里,映射即 **reducer**,长命 driver 流经 `runConsumer` 排空。

Two properties make it testable and correct-by-construction:

两条性质让它可测试、且构造即正确:

- **Deterministic, replayable core.** The reducer is a pure `(state, message) → (state', acpFrames[])` fold — no I/O — so recorded captures replay against it in unit/golden tests. But it is **explicitly stateful per session**: the state (dedup buffer for streamed-vs-consolidated messages, usage accumulator, `messageIdToUuid`, tool-use→result correlation) is a first-class, named artifact, not a hidden variable. Cross-message dedup is a *fold*, not a *map*. / **确定性、可重放的核心。** reducer 是纯 `(state, message) → (state', acpFrames[])` 折叠——无 I/O——故录制的 capture 能在单元/golden 测试里对它重放。但它**显式地 per-session 有状态**:状态(流式-vs-合并消息的去重缓冲、用量累加器、`messageIdToUuid`、tool-use→result 关联)是一等、具名的产物,不是隐藏变量。跨消息去重是*折叠*、不是*映射*。
- **One handler per message type (no mega-switch).** Each source type/subtype has its own small handler + fixtures, so adding a new subtype never touches the others. / **一种消息类型一个 handler(无巨型 switch)。** 每种源类型/子类型有自己的小 handler + fixtures,加一个新子类型绝不动到别的。

| Concern | Lives in |
|---|---|
| reduce dispatch (the fold) | [`../../src/reducer/reduce.ts`](../../src/reducer/reduce.ts) |
| per-session state (dedup, usage accumulator, `messageIdToUuid`, tool correlation) | [`../../src/reducer/state.ts`](../../src/reducer/state.ts) |
| frame builders (chunks, tool_call, usage_update) | [`../../src/reducer/frames.ts`](../../src/reducer/frames.ts) |
| dropped-`system`-subtype events (Tier 3/4) | [`../../src/reducer/events.ts`](../../src/reducer/events.ts) |
| tool kind / structured tool content | [`../../src/reducer/tools.ts`](../../src/reducer/tools.ts) |
| usage accumulation + neutral usage | [`../../src/reducer/usage.ts`](../../src/reducer/usage.ts) |
| permission mapping (round-trip) | [`../../src/reducer/permission.ts`](../../src/reducer/permission.ts) |
| rewind / fork-by-message id map | [`../../src/reducer/rewind.ts`](../../src/reducer/rewind.ts) |
| the drain loop + turn I/O | [`../../src/consumer.ts`](../../src/consumer.ts) · [`../../src/turn.ts`](../../src/turn.ts) |

What this recovers over the stock adapter (rich usage, surfaced events, structured tool content, subagent tagging, rewind) is catalogued from the *client's* angle in [Capabilities](capabilities.md); the `_meta.claudeCode` contract those handlers emit is [`../../src/meta-schema.ts`](../../src/meta-schema.ts). / 它相比官方适配器恢复了什么(富用量、被呈现的事件、结构化工具结果、子智能体标记、rewind),从*客户端*视角编目于 [Capabilities](capabilities.md);这些 handler 发出的 `_meta.claudeCode` 契约见 [`../../src/meta-schema.ts`](../../src/meta-schema.ts)。

## 4. The middleware pipeline / 中间件流水线

A small **ordered pipeline** sits on the egress frame stream and the permission round-trip. It is the productized form of the old `proto-sniff` idea (spec §2): a place to *observe*, *transform*, or *decide* on every frame and every control callback, without the reducer/consumer knowing it exists (they send through a connection that happens to be wrapped). / 一条小小的**有序流水线**坐在出口帧流与权限往返上。它是旧 `proto-sniff` 想法的产品化形态(spec §2):一个对每一帧、每次控制回调*观察*、*变换*或*裁决*的地方,而 reducer/consumer 全然不知它存在(它们经一个恰好被包装的 connection 发送)。

Stages declare a **capability tier** that governs both ordering and fail-policy — the tiers are the design's backbone (see [`../../src/pipeline/types.ts`](../../src/pipeline/types.ts)):

各 stage 声明一个**能力层级(capability tier)**,同时决定排序与失败策略——这些层级是设计的骨架(见 [`../../src/pipeline/types.ts`](../../src/pipeline/types.ts)):

- **`observe`** — read-only; a throw fails **OPEN** (telemetry loss must never block a turn). This is the tier that ships live today. / **`observe`**——只读;抛错 fail **OPEN**(遥测丢失绝不该挡一轮)。这是今天实际交付的层级。
- **`transform`** — may rewrite (or drop) the egress frame; a throw fails **CLOSED** (frame dropped). / **`transform`**——可改写(或丢弃)出口帧;抛错 fail **CLOSED**(帧被丢)。
- **`decide`** — may short-circuit a control round-trip (auto-allow/deny) or rewrite it; a throw fails **CLOSED** (denied). / **`decide`**——可短路一次控制往返(自动允许/拒绝)或改写它;抛错 fail **CLOSED**(拒绝)。

| Pipeline concern | Lives in |
|---|---|
| tier/stage/hook types (`Capability`, `MiddlewareStage`, `Pipeline`, `PermissionDecision`) | [`../../src/pipeline/types.ts`](../../src/pipeline/types.ts) |
| pipeline assembly + ordering + fail-policy | [`../../src/pipeline/pipeline.ts`](../../src/pipeline/pipeline.ts) |
| Seam A — connection decorator (wraps egress frames + `requestPermission`) | [`../../src/pipeline/connection.ts`](../../src/pipeline/connection.ts) |
| telemetry stage + per-turn record + sinks (file/OTEL/HTTP) | [`../../src/pipeline/telemetry.ts`](../../src/pipeline/telemetry.ts) · [`record.ts`](../../src/pipeline/record.ts) · [`otel-sink.ts`](../../src/pipeline/otel-sink.ts) · [`http-sink.ts`](../../src/pipeline/http-sink.ts) |

**What ships vs what's seamed.** The pipeline is **default-absent** — when no stage is configured the manager makes *no* pipeline calls (zero cost). Today the only shipped stage is **telemetry** (`observe`), covered by [Telemetry](telemetry.md). The `transform`/`decide` tiers are live *seams* with a stubbed occupant: they are where **Stage-5 governance** (permission policy, budget, redaction — spec §6/§7, all v2) plugs in without a rewrite. The below-SDK tap has the symmetric mutate/deny seam one layer lower — see [Below-SDK tap](below-sdk-tap.md). / **交付了什么 vs 留了什么缝。** 流水线**默认缺席**——无 stage 配置时管理器*不*做任何流水线调用(零成本)。今天唯一交付的 stage 是**遥测**(`observe`),见 [Telemetry](telemetry.md)。`transform`/`decide` 层级是带打桩占位者的实时*接缝*:它们是 **Stage-5 治理**(权限策略、预算、脱敏——spec §6/§7,均 v2)无须重写即可接入之处。below-SDK 抓取在下一层有对称的 mutate/deny 接缝——见 [Below-SDK tap](below-sdk-tap.md)。

## 5. Cross-cutting concerns / 横切关注点

Two concerns span every layer and so are defined **once and threaded**, not re-invented per layer (spec §2a). / 有两项关注点横跨每一层,因此**只定义一次、贯穿到底**,而非在每层重造(spec §2a)。

- **Cancellation / interrupt** is one model with several touch points: the front-end's `session/cancel` → the session's `AbortController` → the driver's turn `AbortSignal` (Local-SDK aborts the SDK query; Managed-Agents posts `user.interrupt` and cancels the SSE reader) → the permission round-trip's `cancelled` outcome (which throws, ending the turn as `cancelled`) → a `decide` stage's budget-breach `interrupt`. The forced interrupt-and-redirect variant (`_meta.claudeCode.interrupt`) is documented client-side in [Capabilities](capabilities.md) §3. Session/turn lifecycle owning all of this is [`../../src/session.ts`](../../src/session.ts). / **取消 / 中断**是一个模型、多个触点:前端的 `session/cancel` → 会话的 `AbortController` → driver 的轮次 `AbortSignal`(Local-SDK 中止 SDK query;Managed-Agents 发 `user.interrupt` 并取消 SSE reader)→ 权限往返的 `cancelled` 结果(它抛错、把一轮结算为 `cancelled`)→ `decide` stage 的预算超限 `interrupt`。强制中断并改向变体(`_meta.claudeCode.interrupt`)的客户端侧文档见 [Capabilities](capabilities.md) §3。持有这一切的会话/轮次生命周期在 [`../../src/session.ts`](../../src/session.ts)。
- **Error taxonomy** — each source (ACP error, SDK error, MA HTTP failure, shim version-drift, governance denial) maps to an ACP error code at its seam rather than an ad-hoc throw: e.g. a resume against an unknown session id surfaces as `RequestError.resourceNotFound` at driver query-creation; MA `fork` (no primitive) throws `RequestError.invalidParams`. The spec §2a additionally reserves an optional `_meta.claudeCode.error{kind}` annotation as a *design* axis — it is a spec concept, not a shipped `_meta` field today. / **错误分类学**——每个源(ACP 错误、SDK 错误、MA HTTP 失败、shim 版本漂移、治理拒绝)在其接缝映射到一个 ACP 错误码,而非临时抛错:如 resume 一个未知会话 id 在 driver query 创建处呈现为 `RequestError.resourceNotFound`;MA `fork`(无原语)抛 `RequestError.invalidParams`。spec §2a 另预留一个可选的 `_meta.claudeCode.error{kind}` 注解作为*设计*轴——它是 spec 概念、今天尚非已交付的 `_meta` 字段。

## Reading the tree in one table / 用一张表读懂目录树

| Concept | Where it lives |
|---|---|
| front-ends (agent / server) | [`src/frontend/stdio.ts`](../../src/frontend/stdio.ts) · [`src/frontend/server.ts`](../../src/frontend/server.ts) |
| pluggable drivers | [`src/driver/`](../../src/driver/) (`local-sdk.ts`, `managed-agents.ts`, `types.ts`, `config.ts`) |
| mapping core (reducer) | [`src/reducer/`](../../src/reducer/) + drain loop [`src/consumer.ts`](../../src/consumer.ts) · [`src/turn.ts`](../../src/turn.ts) |
| middleware pipeline | [`src/pipeline/`](../../src/pipeline/) |
| session store / turn lifecycle / cancellation | [`src/session.ts`](../../src/session.ts) |
| capability negotiation + `_meta` version + identity | [`src/meta.ts`](../../src/meta.ts) · [`src/capabilities.ts`](../../src/capabilities.ts) · [`src/meta-schema.ts`](../../src/meta-schema.ts) |

## See also / 参见

- **Design docs (authoritative):** [`../overview-design.md`](../overview-design.md) (§Engine shape, §Modularity & observability) · [`../overview-spec.md`](../overview-spec.md) (§2 Architecture, §2a Cross-cutting concerns).
- **Sibling guide pages:** [Backends](backends.md) (which driver, parity deltas) · [Capabilities](capabilities.md) (what the mapping recovers, client-side) · [Permissions & tools](permissions-and-tools.md) (the permission + tool-use surface) · [Below-SDK tap](below-sdk-tap.md) (the shim's mutate/deny seam) · [Telemetry](telemetry.md) (the shipped `observe` stage).
- **Deployment shapes:** [Agent mode](agent-mode.md) · [Server mode](server-mode.md) · [Security & operations](security-and-operations.md).
