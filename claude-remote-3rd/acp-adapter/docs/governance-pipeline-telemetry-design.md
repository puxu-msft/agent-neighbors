# Design — governance middleware pipeline + telemetry (v2 Stage 4, slice 1)

> 文档约定:英文一段 + 中文一段交叉双语(用户母语中文);代码标识符保持英文半角。本文是 [`plan.md`](plan.md) Stage 4/5(治理网关)的第一个切片的设计依据,遵循 [`spec.md`](spec.md) §6 的治理约束(operator-locked vs client-overridable、redaction-before-sink)。动代码前先对抗复审。
>
> This is the design-of-record for the FIRST slice of the v2 governance track ([`plan.md`](plan.md) Stage 4/5): the **middleware-pipeline foundation** + a **telemetry stage** with an **OTEL/HTTP sink**. It honours [`spec.md`](spec.md) §6's governance constraints. Adversarial review precedes any code.

## Status / 状态

**Design — not yet implemented.** Server mode (Stage 7) has shipped; this begins the operator/governance product on the same v1 engine. The driving need chosen with the user is **observability first**; the pipeline it rides on is designed general (it is the load-bearing seam for every later stage — audit / policy / budget / redaction), but only the telemetry stage is implemented in this slice.

**设计阶段,尚未实施。** server 模式已交付;本切片在同一 v1 引擎上开启 operator/治理产品线。与用户定的驱动需求是**先做可观测性(遥测)**;它所挂载的管道按**通用**设计(是后续每个 stage——审计/策略/预算/脱敏——的承重接缝),但本切片只实现遥测这一个 stage。

## 1. Goals / non-goals — scope at a glance / 目标速览

**In scope (this slice) / 本切片目标:** the general, ordered, bidirectional **middleware pipeline** (interface + the observe path fully wired + fail-policy + config split + zero-cost-when-empty) · one **telemetry stage** (per-turn metadata records) · an **OTEL and HTTP sink** (TLS + bearer, fail-open, bounded buffering) · the pipeline usable in **both** front-ends (stdio + server), telemetry **default-on in server**, opt-in in stdio.

**Explicitly out (later slices, but the pipeline interface must accommodate them) / 明确非目标(后续切片,但管道接口须能容纳):** append-only/hash-chained **audit** of prompt/tool CONTENT (hard-gated on redaction — see §6) · **permission policy** (matchers / sandbox / `reject_always` / auto-decide) · **per-session budget** (cost cap → interrupt) · **redaction/DLP** · the Form-B shim. Each is a future stage on this pipeline, each its own spec→plan→implement cycle.

**Non-goals (this feature) / 非目标:** multi-tenant identity/RBAC · a metrics UI/dashboard (we EMIT to OTEL/HTTP; visualization is the operator's collector) · changing ACP wire semantics · sampling/aggregation in-process (the collector does that).

## 2. Where the pipeline sits / 管道位置

The engine already funnels everything a governance layer needs through **two seams**, both around the `TurnConnection` (`turn.ts`) the reducer/consumer send through:

引擎已把治理层需要的一切收束到 `TurnConnection`(`turn.ts`)周围的**两个接缝**:

- **inbound to the client:** `connection.sessionUpdate(frame)` — every `session/update` frame (assistant chunks, tool calls, usage) + the `_claude/event` notifications.
- **outbound control (reverse flow):** `connection.requestPermission(req)` — the `request_permission` round-trip.
- **turn lifecycle:** `prompt()` start → the reducer's `settle` (stopReason + usage) at turn end.

The pipeline is a **decorator over `TurnConnection`** plus turn-lifecycle hooks, inserted where the agent is built (`agent.ts` / the front-end factory) so it wraps the connection BEFORE the session manager uses it. The engine core (reducer / consumer / session) stays **unaware of the pipeline** — it just sends through a `TurnConnection` that happens to be pipeline-wrapped. This is the same "engine core has zero inbound arrows from a cross-cutting concern" discipline the server registry followed (an optional, default-absent wrap).

管道 = **`TurnConnection` 的装饰器** + 轮次生命周期钩子,在构建 agent 处(`agent.ts` / 前端工厂)插入,使它在 session manager 使用前包住 connection。引擎核心对管道**一无所知**——它只是往一个恰好被管道包裹的 `TurnConnection` 发送。与 server registry 同一纪律(可选、默认不存在的包裹)。

```mermaid
flowchart LR
    RED["reducer / consumer<br/>(engine core — unaware)"]
    subgraph PIPE["Pipeline (decorator over TurnConnection) — ORDERED stages"]
      direction TB
      S1["stage 1 · observe<br/>(telemetry)"]
      S2["stage 2 · transform<br/>(redaction — FUTURE)"]
      S3["stage 3 · decide<br/>(policy/budget — FUTURE)"]
    end
    CONN["real TurnConnection<br/>(stdio ndjson / ws / http)"]
    SINK["sink: OTEL / HTTP<br/>(fail-open, buffered)"]
    RED -->|"sessionUpdate / requestPermission / settle"| PIPE
    PIPE --> CONN
    S1 -.->|"per-turn record"| SINK
    style S1 fill:#eef7ee,stroke:#27ae60
    style S2 fill:#f4f4f4,stroke:#999,stroke-dasharray:4
    style S3 fill:#f4f4f4,stroke:#999,stroke-dasharray:4
    style SINK fill:#e9f0ff,stroke:#2c6fbf
```

## 3. The middleware-pipeline interface (the foundation) / 管道接口(地基)

The load-bearing design. A pipeline is an **ordered list of stages**; each stage is a single-purpose unit that declares its **capability**, so the pipeline can enforce fail-policy + ordering by construction.

承重设计。管道 = **有序 stage 列表**;每个 stage 单一职责、声明**能力等级**,管道据此按构造强制失败策略与排序。

```ts
type Capability = "observe" | "transform" | "decide";

interface MiddlewareStage {
  readonly name: string;
  readonly capability: Capability;
  // Turn lifecycle (telemetry needs these for timings + the terminal record):
  onTurnStart?(ctx: TurnContext): void;
  onTurnSettle?(ctx: TurnContext, settle: TurnSettle): void;
  // Inbound frame heading to the client. observe → returns void (read-only);
  // transform → MAY return a rewritten frame (e.g. redaction). Never for observe.
  onFrame?(ctx: TurnContext, frame: SessionUpdate): void | SessionUpdate;
  // Outbound control round-trip. decide → MAY short-circuit with an outcome
  // (auto-allow/deny) WITHOUT calling the client (policy/budget). observe/transform
  // only see it.
  onPermissionRequest?(ctx: TurnContext, req: RequestPermissionRequest):
    void | { shortCircuit: RequestPermissionResponse } | { rewrite: RequestPermissionRequest };
}

interface TurnContext {
  readonly sessionId: string;
  readonly transport: "stdio" | "ws" | "http";
  readonly startedAt: number;        // ms, set at onTurnStart
  firstChunkAt?: number;             // ms, set by the pipeline on the first agent chunk
  model?: string;                    // filled from the first usage/init frame
  // A per-turn scratchpad stages may use (keyed by stage name) — no cross-stage coupling.
  readonly scratch: Map<string, unknown>;
}
```

**Contracts the pipeline enforces / 管道强制的契约:**

- **Ordering is explicit + fixed by capability tiers, not registration accident.** Effective order: all `transform` (e.g. redaction) run **before** any `observe` that persists (telemetry/audit) — so a persisting stage never sees un-redacted content (§6). `decide` stages run first on the control path (short-circuit before the client is bothered). Within a tier, registration order. 有序按能力分层固定(非注册偶然):`transform`(脱敏)先于任何会持久化的 `observe`;`decide` 在控制路径最先(短路)。
- **Fail-policy per capability / 按能力的失败策略:** an `observe` stage that throws is **fail-open** (logged to stderr, swallowed — telemetry loss must NEVER block a real turn). A `transform`/`decide` stage that throws is **fail-closed** (the frame/permission is denied/dropped — a redaction failure must not leak content). This is why capability is declared, not inferred. 观测 stage 抛错 **fail-open**(遥测丢失绝不阻断真实流量);transform/decide 抛错 **fail-closed**(脱敏失败绝不泄露)。
- **Zero-cost when empty / 空管道零成本:** an empty pipeline (no stages) is a straight pass-through to the real `TurnConnection` — the wrap is not even installed when no stage is configured. Measured, not asserted (a micro-benchmark in the plan). 空管道即直通,压根不安装;开销实测。
- **The pipeline never blocks the wire on a sink.** Stages hand records to a sink that is asynchronous + fail-open (§5); `onTurnSettle` returns immediately. 管道绝不因 sink 阻塞 wire。

## 4. The telemetry stage / 遥测 stage

An `observe` stage. It produces **exactly one metadata record per turn** at `onTurnSettle`, timed from the turn lifecycle + the reducer's usage/cost (which v1 already computes).

一个 `observe` stage,在 `onTurnSettle` 产出**每轮恰好一条元数据记录**。

```ts
interface TurnRecord {
  schemaVersion: 1;                  // versioned (record schemas evolve)
  ts: string;                        // ISO-8601, turn settle time
  sessionId: string;
  transport: "stdio" | "ws" | "http";
  model?: string;
  stopReason: string;                // end_turn | cancelled | max_turn_requests | ...
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; costUsd?: number };
  timing: { ttftMs?: number; durationMs: number };  // ttft = startedAt→firstChunk; duration = startedAt→settle
}
```

**Why telemetry is safe to ship BEFORE redaction (the key sequencing reason) / 遥测能先于脱敏交付的关键排序理由:** the record is **content-free** — model/usage/timings/stopReason, **no prompt text, no tool inputs, no assistant text**. So it carries no plaintext secrets and is EXEMPT from the redaction-before-sink gate. Audit (which persists CONTENT) is the stage that is hard-gated on redaction; telemetry is not. The interface still routes telemetry through the same fail-policy + ordering machinery so audit slots in later without reshaping it. 记录**无内容**(model/usage/timing/stopReason,无 prompt/工具输入/助手文本),故无明文机密、免于 redaction-before-sink 门;审计(持久化内容)才是被脱敏硬门控的那个。

## 5. The sink — OTEL + HTTP / sink

The record destination. Two sinks in this slice (the user chose OTEL/HTTP first, not file-only), behind one `TelemetrySink` interface so more (file, etc.) slot in later.

记录目的地。本切片两种 sink(用户选 OTEL/HTTP 先行),统一在一个 `TelemetrySink` 接口后。

```ts
interface TelemetrySink {
  emit(record: TurnRecord): void;    // NON-blocking, fail-open; buffers internally
  flush(): Promise<void>;            // on dispose / shutdown
}
```

- **OTEL sink:** emit each record as an **OTLP log record** (a per-turn event with the fields as attributes) over OTLP/HTTP to `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT`. Rationale: per-turn events are logs/events, not continuous metrics; OTLP/HTTP (protobuf or JSON) needs no gRPC dep and rides the same fetch stack. (Metrics-style counters/histograms are an evolution seam, not this slice.) 每条记录作 **OTLP log record**(逐轮事件、字段为 attribute)经 OTLP/HTTP 发往端点。
- **HTTP sink:** POST newline-delimited JSON (`TurnRecord` per line) in small batches to `CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT`, with a configurable bearer/header + **HTTPS required** (a cleartext telemetry endpoint on a routable interface is refused, mirroring the server's loopback rule). HTTP sink:批量 POST NDJSON,带 bearer、**强制 HTTPS**。
- **Fail-open + bounded buffering (both) / 失败开放 + 有界缓冲:** `emit` never throws and never awaits the network. Records queue in a **bounded ring buffer**; a background flusher batches + retries with backoff; on overflow, **drop-oldest + increment a dropped-count** (itself surfaced as a periodic diagnostic record). A dead collector degrades telemetry, never the agent. `emit` 绝不抛、不等网络;有界环形缓冲 + 后台批量重试;溢出**丢最旧 + 计数**;collector 死只降级遥测、不动 agent。
- **TLS/auth:** endpoint must be `https://` (or explicit `CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE=1` for a trusted-network/localhost collector); a bearer/header from config is sent on every request. 端点须 `https://`(或显式放行);每请求带 bearer。

## 6. Config — operator-locked / 配置(operator-locked)

Telemetry config is **operator-locked** (never client-overridable via `_meta` — a tenant must not silence or redirect its own telemetry, spec §6). Layered env < flag, mirroring `config.ts`:

遥测配置 **operator-locked**(绝不经 `_meta` 由 client 覆盖——租户不得静音/改向自己的遥测)。

- `CLAUDE_ACP_TELEMETRY` = `off | server | all` (default `server` in server mode → on; `off` in stdio unless set to `all`).
- `CLAUDE_ACP_TELEMETRY_SINK` = `otlp | http` (+ future `file`).
- `CLAUDE_ACP_TELEMETRY_OTLP_ENDPOINT` / `..._HTTP_ENDPOINT`, `..._HEADERS` (comma `k=v`), `..._ALLOW_INSECURE`, `..._BUFFER_MAX` (ring size).
- Config validation fails **closed at startup** if telemetry is enabled with no/invalid endpoint (fail-safe: a misconfigured operator learns immediately, rather than silently losing all telemetry). Reuses the `serverConfigError`-style pure validator.

## 7. Testing strategy / 测试策略

- **Pipeline unit:** ordering (transform-before-persisting-observe, decide-first on control), fail-policy (observe throw → fail-open pass-through; transform throw → fail-closed drop; decide throw → deny), zero-cost (empty pipeline === the bare connection; a micro-benchmark asserts no measurable per-frame overhead), scratch isolation.
- **Telemetry stage:** a settle → the exact `TurnRecord` (usage/cost from the reducer, ttft from the first chunk frame, duration from start→settle); content-free (assert no prompt/tool/assistant text ever appears in a record — a mutation that leaks content must fail a test).
- **Sink (independent oracle):** a real local HTTP collector (an ephemeral `Bun.serve`) receives the POST/OTLP and the test asserts the wire bytes; **fail-open** (kill the collector → turns still settle, records buffer then drop with a counted diagnostic); **backpressure** (flood → drop-oldest, bounded memory); **HTTPS-required** (an `http://` endpoint without the insecure flag is refused at config validation).
- **Integration:** a prompt through `serve()`/the server front-end with telemetry on → the record reaches a fake collector; with telemetry off → zero sink traffic + zero pipeline overhead. `bun test` + typecheck + lint green; ≥80% per-file coverage; `reduce.ts` verbatim.

## 8. Scope boundaries (four-way) / 范围边界(四分类)

- **Phased (will do, in order) / 分阶段:** (1) this slice — pipeline foundation + telemetry + OTEL/HTTP sink; (2) redaction/DLP stage (`transform`) — the prerequisite for (3); (3) audit stage (persist CONTENT, append-only + hash-chained, gated on (2)); (4) permission policy (`decide`); (5) budget (`decide` + interrupt); (6) file sink + OTEL metrics.
- **Deferred (in the goal, not now) / 暂不做:** multi-tenant RBAC · sampling/aggregation in-process · a dashboard · gRPC OTLP.
- **Non-goals / 非目标:** changing ACP wire semantics · client-overridable telemetry · bypassing Anthropic safety.
- **Evolution seams / 演进缝:** the `Capability` tiers + fail-policy are designed so audit/policy/budget/redaction are "add a stage" (no interface reshape); the `TelemetrySink` interface generalizes to a `Sink<Record>` when audit needs its own sink; the config split is the enforcement point for operator-locked-vs-client-overridable as more knobs land.

## 9. Security / 安全

- **Redaction-before-persisting-sink is a pipeline CONSTRUCTION invariant, not a convention** — the ordering tier guarantees any future persisting stage runs after `transform` (redaction). Baked in now though redaction is unimplemented, so it cannot be violated by a later author. 脱敏先于持久化 sink 是**构造不变量**,现在就固化。
- **Telemetry carries no content** (§4) — the one reason it ships first; a test forbids content leaking into a record.
- **Operator-locked config** (§6) — `_meta` cannot touch telemetry; a tenant can't silence/redirect it.
- **HTTPS-required + fail-safe config validation** (§5/§6) — no cleartext telemetry on a routable interface; a misconfig fails closed at startup.
