# Design — governance middleware pipeline + telemetry (v2 Stage 4, slice 1)

> 文档约定:英文一段 + 中文一段交叉双语(用户母语中文);代码标识符保持英文半角。本文是 [`plan.md`](plan.md) Stage 4/5(治理网关)第一个切片的设计依据,遵循 [`spec.md`](spec.md) §6 的治理约束(operator-locked vs client-overridable、redaction-before-sink)。已过一轮独立对抗复审(§10),动代码前再复审。
>
> Design-of-record for the FIRST v2 governance slice: the **middleware-pipeline foundation** + a **telemetry stage** + an **OTEL/HTTP sink**. **Rewritten after adversarial review round 1** (§10) overturned the original "pure `TurnConnection` decorator, engine-core-unaware" premise — the settle is a return value, not a send, and cost isn't in the settle.

## 1. Goals / non-goals — scope at a glance / 目标速览

**In scope (this slice) / 本切片目标:** the general, ordered, **async** middleware pipeline (interface + the egress-decorator seam + the session-layer **lifecycle-emit** seam + capability/fail-policy + config split + zero-cost-when-absent) · one **telemetry stage** (per-turn metadata records, incl. `tools{name:count}`/`numTurns`/`retries` per spec §7) · an **OTEL + HTTP sink** (SDK exporter, TLS + bearer, fail-open, bounded buffering, flush-on-shutdown) · pipeline usable in **both** front-ends, telemetry **default-on in server**, opt-in in stdio.

**Explicitly out (later slices; the interface must ACCOMMODATE them without reshape) / 明确非目标(后续切片;接口须容纳、不重塑):** **redaction/DLP** (`transform`, possibly async) · append-only/hash-chained **audit** of CONTENT · **permission policy** (`decide`, possibly async) · **budget** (`decide` + interrupt) · Form-B shim. Each a future stage.

**Non-goals (this feature) / 非目标:** multi-tenant RBAC · in-process sampling/aggregation (the collector's job) · a dashboard · gRPC OTLP · changing ACP wire semantics · client-overridable telemetry.

## 2. Where the pipeline sits — TWO seams, not one / 管道位置——两个接缝

The original design claimed a single decorator over `TurnConnection` that also saw the turn lifecycle. **Review round 1 (CRITICAL-1) proved that false:** `TurnConnection` (turn.ts:19-24) has only `sessionUpdate`/`requestPermission`/`notify`; the **settle is RETURNED** (consumer `settleActive`→`runtime.submit`→session.ts:418; per-turn `driveTurn` return→session.ts:458), never sent through the connection. So the pipeline needs **two** seams:

原设计称管道是 `TurnConnection` 的单一装饰器且能看到轮次生命周期。**复审第 1 轮(CRITICAL-1)证否:** settle 是**返回值**、不经 connection。故需**两个**接缝:

- **Seam A — egress/control decorator over `TurnConnection`** (frames + `request_permission`): wraps `sessionUpdate`/`requestPermission` where the agent is built (`agent.ts`/`serve.ts`/`frontend/server.ts`). The reducer/consumer stay UNAWARE (they send through a `TurnConnection` that happens to be wrapped). This carries `onFrame` (egress transform) + `onPermissionRequest` (control decide). 接缝 A:`TurnConnection` 的 egress/控制装饰器,reducer/consumer 无感。
- **Seam B — a narrow lifecycle-emit from the session-manager** (`session.ts` `prompt`): wraps the turn in a `try/finally` — `pipeline.onTurnStart(ctx)` before `runtime.submit`/`driveTurn`, and `pipeline.onTurnSettle(ctx, outcome)` in the **`finally`** so it fires on EVERY exit — normal return, cancel, AND a thrown error (review round-2 R2-1: `runtime.submit` THROWS on husk/at-capacity/stream-death, jumping past a post-return emit). On a throw there is no settle object, so the manager **synthesizes** a `TurnOutcome` (`stopReason: "error"`, the error kind, no usage). **This is the honest correction:** the reducer/consumer stay unaware, but the **session-manager layer gains one optional, default-absent lifecycle-emit** (an injected optional `pipeline`, undefined → the calls are no-ops → zero behaviour change, exactly like the `registry`/`ServerHooks` injection, session.ts:126-136). 接缝 B:session-manager 在 `try/finally` 里发射(`onTurnStart` 前、`onTurnSettle` 在 `finally` 故正常/取消/抛错都触发;抛错时合成 `TurnOutcome`);可选、默认不存在→no-op。

```mermaid
flowchart TB
    subgraph mgr["session-manager (prompt) — Seam B"]
      P["onTurnStart(ctx) → submit/driveTurn → onTurnSettle(ctx, settle)"]
    end
    subgraph conn["TurnConnection decorator — Seam A"]
      F["onFrame (egress transform) · onPermissionRequest (decide)"]
    end
    subgraph persist["persist bus (sink-bound) — separate from client egress"]
      OBS["observers/persisters: telemetry (now) · audit (future)"]
    end
    P -->|"turn ctx + settle(usage+cost+model)"| OBS
    F -->|"frame copy (for ttft + tool counts)"| OBS
    F -->|"(possibly transformed) frame"| CLIENT["real TurnConnection → client"]
    OBS --> SINK["OTEL / HTTP sink (fail-open, buffered, flush-on-shutdown)"]
    style OBS fill:#eef7ee,stroke:#27ae60
    style SINK fill:#e9f0ff,stroke:#2c6fbf
```

**Egress vs persist split (fixes HIGH-5/HIGH-6).** A frame has TWO destinations: the **client egress** (what the user sees) and the **persist bus** (what telemetry/audit record). `onFrame`'s egress transform mutates the CLIENT-bound frame; persisters get their own copy on the persist bus with **independent** redaction ordering. So "redact for the audit sink but pass full output to the client" and "audit the RAW before redaction" are both **expressible** (a persister declares whether it wants the raw or the persist-redacted copy) — the original single-path decorator could not express either. **egress 与 persist 分离**:egress transform 改客户端帧;persister 在独立 persist 总线上取自己的副本、独立排序,故「只对 sink 脱敏、客户端不改」与「审计原文再脱敏」都可表达。

## 3. The pipeline interface — ASYNC, capability-tiered / 管道接口(异步、能力分层)

**All hooks are async (fixes HIGH-4).** The future stages this seam exists to host — DLP calling an external classifier, a policy-server lookup, a budget read from Redis — are inherently async; a synchronous signature would force a reshape (the "add a stage, no reshape" promise). So freeze the async model now.

**所有钩子异步(修 HIGH-4)。** 未来 stage(DLP 外部分类器、策略服务查询、预算 Redis 读)天然异步;同步签名必被重塑。故现在就冻结异步模型。

```ts
type Capability = "observe" | "transform" | "decide";

interface MiddlewareStage {
  readonly name: string;
  readonly capability: Capability;
  // Seam B — turn lifecycle. Telemetry uses these for timings + the terminal record.
  // `outcome` is the manager-level TurnOutcome (§4) — NOT the ACP PromptResponse — so
  // it carries cost/model/numTurns; on a thrown turn it is a synthesized error outcome.
  onTurnStart?(ctx: TurnContext): Promise<void>;
  onTurnSettle?(ctx: TurnContext, outcome: TurnOutcome): Promise<void>;
  // Seam A — egress frame to the client. observe → void (read-only); transform →
  // MAY return a rewritten frame (mutates the CLIENT stream). Persist-side redaction
  // is a separate persister concern (§2), not this.
  onFrame?(ctx: TurnContext, frame: SessionUpdate): Promise<void | SessionUpdate>;
  // Seam A — control round-trip. decide → MAY short-circuit (auto-allow/deny) without
  // the client, or rewrite; observe/transform only see it.
  onPermissionRequest?(ctx: TurnContext, req: RequestPermissionRequest):
    Promise<void | { shortCircuit: RequestPermissionResponse } | { rewrite: RequestPermissionRequest }>;
}

interface TurnContext {
  readonly sessionId: string;
  readonly transport: "stdio" | "ws" | "http";
  readonly startedAt: number;   // ms, onTurnStart
  firstChunkAt?: number;        // ms; pipeline sets it on the first agent TEXT chunk (§4)
  toolCalls: Map<string, number>; // tool name → count; pipeline tallies from tool_call frames
  readonly scratch: Map<string, unknown>; // per-stage, no cross-stage coupling
}
```

**Contracts / 契约:**
- **Ordering by capability tier, then registration.** On the persist bus: `transform` (persist-redaction) before any persisting `observe`. On egress: `transform` before the client sees the frame. On control: `decide` first (short-circuit). Within a tier, registration order. A persister may opt into the **raw** (pre-redaction) copy explicitly (HIGH-6). 排序按能力分层再注册序;persister 可显式取原文副本。
- **Fail-policy per capability.** `observe` throw → **fail-open** (stderr-logged, swallowed; telemetry loss NEVER blocks a turn). `transform`/`decide` throw → **fail-closed** (frame dropped / permission denied; a redaction failure never leaks). Async: a hook that hangs is bounded by a per-stage timeout (fail-closed for transform/decide, fail-open for observe) so it can't wedge the turn. 观测抛错 fail-open;transform/decide fail-closed;异步超时兜底。
- **Zero-cost when absent.** No stages configured → the decorator + lifecycle-emit are not installed (the bare `TurnConnection` + no-op calls). Measured (a micro-benchmark), not asserted. 无 stage 即不安装,开销实测。

## 4. The telemetry stage + record / 遥测 stage 与记录

An `observe` persister. One record per turn at `onTurnSettle`. **The delivery channel is a `TurnOutcome`, not the ACP `PromptResponse` (fixes CRITICAL-2 + review round-2 R2-1/R2-3):**

**一个 `observe` persister,每轮一条记录。交付通道是 `TurnOutcome`(非 ACP `PromptResponse`):**

Round-1 said "extend `TurnSettle` with cost/model" — round-2 proved that necessary-but-**insufficient** for the LONG-LIVED (primary) backend: the consumer assembles a `PromptResponse` copying ONLY `stopReason`+`usage` (consumer.ts:417-420) and every `settleActive(...)`/`boundarySettle()` site (consumer.ts:251-255,303,349,384) drops the rest. So the fix is a **delivery-channel** change, spelled out (do NOT under-state it as "just add a field"):

1. Define `TurnOutcome = { stopReason; usage?: ResponseUsage; costUsd?; model?; numTurns?; retries? }` — the manager-level settle. `usage` is **OPTIONAL** (cancelled/error/`driveTurn`-fallback turns carry none — review round-2 R2-2). The ACP `PromptResponse` returned to the client stays the `{stopReason, usage}` subset.
2. The reducer's `handleResult` (reduce.ts:572-587) already has `total_cost_usd`, `state.lastAssistantModel`, and (add to `SdkResultMessage`, types.ts:101-111, + read here) `num_turns` — bundle them into the reducer's `TurnSettle`. Frame output stays verbatim (`usageFrames` untouched).
3. **Widen `SessionRuntime.submit`** to resolve a `TurnOutcome` (or expose a parallel per-turn outcome channel the manager reads), and thread cost/model/numTurns through EVERY `settleActive`/`boundarySettle` site so the long-lived path delivers them — not just the per-turn `driveTurn` path (which already propagates `result.settle`, turn.ts:62). `session.ts` `prompt` passes the `TurnOutcome` to `onTurnSettle` and returns the `PromptResponse` subset to ACP.

`numTurns` therefore rides the **settle channel** (it is NOT in any frame — review round-2 R2-3, `grep num_turns src/` = 0), correcting §-earlier's "tallied on the egress path" for that field. `ttft` + `tools{name:count}` genuinely ARE egress-frame-derivable (tallied into `TurnContext`); `retries` is included only if cheaply available at the result, else omitted + noted.

```ts
interface TurnRecord {              // CONTENT-FREE by construction (§9) — closed set of metadata primitives
  schemaVersion: 1;
  ts: string;                       // ISO-8601, settle time
  sessionId: string;                // NB: adopted ids are client-supplied (§9 LOW-1)
  transport: "stdio" | "ws" | "http";
  model?: string;                   // from TurnOutcome
  stopReason: string;               // end_turn | cancelled | error | max_turn_requests | ...
  usage?: {                         // OPTIONAL — absent for cancelled/error turns (R2-2)
    inputTokens; outputTokens; cacheReadTokens; cacheWriteTokens; totalTokens; costUsd?: number };
  timing: { ttftMs?: number; durationMs: number };  // always present (from ctx timings)
  tools: Record<string, number>;    // tool NAME → count (names are not content) — egress-tallied
  numTurns?: number;                // via the settle channel (not a frame)
  retries?: number;                 // via the settle channel if available at the result
}
```

A **cancelled/error turn** still produces a record: `stopReason` (`cancelled`/`error`) + `timing` + `tools`, `usage` absent — schema-valid because `usage` is optional. So no turn silently vanishes from telemetry, and no record violates its own schema.

**`ttft` definition (fixes LOW-2):** the first **`agent_message_chunk` that is a real assistant TEXT token** — NOT `agent_thought_chunk` (thinking) and NOT a Tier-4 `eventChunk` (frames.ts:77-83). Pinned so ttft is unambiguous. **Scope restored (MEDIUM-4):** `tools{name:count}`/`numTurns`/`retries` from spec §7 are back in (content-free, operator-useful); the earlier omission was an un-flagged cut.

## 5. The sink — OTEL + HTTP / sink

```ts
interface TelemetrySink { emit(record: TurnRecord): void; flush(): Promise<void>; }
```

- **Use the OTEL JS SDK's OTLP/HTTP exporter, NOT a hand-rolled wire (fixes MEDIUM-2, `battle-tested-over-hand-rolled`).** Decision (logs-vs-metrics, reconciling spec §7 which named metric ids): emit the **counters** (tokens, cost) as OTEL **metrics** with the binary's names (`claude_code.token.usage`, `claude_code.cost.usage`, `claude_code.active_time` per spec §7) + attributes (model/transport/stopReason), and the **per-turn event** (ttft/duration/tools) as an OTLP **log record**. Both via `@opentelemetry/exporter-*-otlp-http` (add as a dep; pin the latest stable). Rationale recorded so the plan doesn't re-litigate. 用 OTEL SDK 的 OTLP/HTTP exporter、不手搓;counter 走 metric(用二进制的 metric 名)、per-turn 事件走 log。
- **HTTP sink:** batch-POST NDJSON (`TurnRecord`/line) to the endpoint, bearer/header from config, **HTTPS required** (cleartext refused unless `..._ALLOW_INSECURE=1`).
- **Fail-open + bounded ring buffer:** `emit` never throws/awaits the network; a background flusher batches + retries with backoff; overflow → **drop-oldest + counted** (surfaced as a periodic diagnostic). A dead collector degrades telemetry only. `emit` never awaiting + `onTurnSettle` returning immediately compose correctly (review positive).
- **flush-on-shutdown (fixes MEDIUM-3):** `sink.flush()` is wired into the server SIGTERM/SIGINT handler (frontend/server.ts:81-86) BEFORE `process.exit`, and the stdio exit path (stdio.ts:24-33). **Plumbing (review round-2 R2-5):** the sink is created deep in the per-connection agent factory, but `runServer` holds no reference — so `createAcpServer`/`runServer` must return a **flush handle** (the sink, or a `dispose()` that flushes) up to the shutdown closure; the plan pins this handle. A clean shutdown doesn't drop the last N records; hard-crash loss is accepted (fail-open). 清关时 flush(需把 flush handle 上提到 shutdown);硬崩溃丢失可接受。

## 6. Config — operator-locked, env-only / 配置

Telemetry config is **operator-locked** — never client-overridable via `_meta` (a tenant must not silence/redirect its own telemetry, spec §6). **Added decision (review LOW-4):** telemetry joins spec §6's operator-locked enumeration (policy/budget/audit/redaction/shim → + telemetry). **env-only** (review LOW-3: `config.ts` `readConfig` is env-only; no file/flag layer to "mirror"):

- `CLAUDE_ACP_TELEMETRY` = `off | server | all` (default `server`).
- `CLAUDE_ACP_TELEMETRY_SINK` = `otlp | http` (+ future `file`), `..._OTLP_ENDPOINT` / `..._HTTP_ENDPOINT`, `..._HEADERS` (`k=v,k=v`), `..._ALLOW_INSECURE`, `..._BUFFER_MAX`.
- **Fail-closed at startup** if enabled with no/invalid endpoint (a `serverConfigError`-style pure validator; a misconfigured operator learns immediately). 启用但端点缺失/非法→启动即 fail-closed。

## 7. Testing strategy / 测试策略

- **Pipeline unit:** ordering (persist-transform before persisting-observe; decide-first; raw-copy opt-in), fail-policy (observe throw→fail-open pass-through; transform/decide throw or timeout→fail-closed), async composition, zero-cost-when-absent (micro-benchmark), scratch isolation.
- **Lifecycle-emit (Seam B):** a `prompt()` through the manager with a fake pipeline fires `onTurnStart` then `onTurnSettle(TurnOutcome)` exactly once per turn; cancelled turns fire it with `usage` absent; a THROWN turn (husk/at-capacity/stream-death) still fires it (from the `finally`) with a synthesized error outcome; NO pipeline → no calls (zero behaviour change vs the shipped session tests).
- **Settle extension + delivery (blast radius, honest):** `TurnSettle`/`TurnOutcome` grow `costUsd`/`model`/`numTurns`; the **5 strict `expect(run.settle).toEqual({stopReason, usage})` assertions in `reducer.test.ts` (lines 26,43,93,183,287) MUST be updated** to include the new fields (a `toEqual` is exact — this is not "stays green", review round-2 R2-4). Frame goldens/neutral-compat/gap-8 DO stay verbatim (`usageFrames` untouched). The long-lived delivery is covered by a consumer test asserting the widened `submit` outcome carries cost/model on the primary path (not just the per-turn `driveTurn` path).
- **Telemetry stage:** settle+ctx → the exact `TurnRecord`; **content-free** — a mutation adding any content-bearing field (prompt/tool-arg/assistant text) to `TurnRecord` MUST fail a test (structural, not just known-shape).
- **Sink (independent oracle):** a real local collector (`Bun.serve`) receives OTLP/HTTP; assert the wire; **fail-open** (kill collector → turns settle, records buffer→drop+count); **backpressure** (flood → bounded memory); **HTTPS-required** (http endpoint refused at validation); **flush-on-shutdown** (SIGTERM flushes the buffer).
- **Integration:** a prompt through the server front-end with telemetry on → record at a fake collector; off → zero traffic + zero overhead. `bun test`+typecheck+lint green; ≥80% per-file; `reduce.ts` frame output verbatim.

## 8. Scope boundaries (four-way) / 范围边界(四分类)

- **Phased:** (1) this slice; (2) redaction/DLP (`transform`, async-capable); (3) audit (persist CONTENT, append-only+hash-chained, on the persist bus after persist-redaction — or raw-audit before, if declared); (4) policy (`decide`); (5) budget (`decide`+interrupt); (6) file sink.
- **Deferred:** multi-tenant RBAC · in-process aggregation · dashboard · gRPC OTLP.
- **Non-goals:** client-overridable telemetry · ACP wire changes · bypassing Anthropic safety.
- **Evolution seams:** the async capability-tiered interface + the egress/persist split host audit/policy/budget/redaction as "add a stage" (verified against their async + redaction-path needs, review HIGH-4/5/6); the `TelemetrySink` generalizes to `Sink<Record>` for audit; the config split enforces operator-locked-vs-client-overridable as knobs land.
- **Recorded decision (HIGH-6):** raw-audit-before-redaction is **expressible** (a persister opts into the raw copy) but **not implemented** this slice — recorded so the interface doesn't foreclose the compliance pattern.

## 9. Security / 安全

- **Content-free is STRUCTURAL, not a per-author judgment (fixes MEDIUM-1).** `TurnRecord` is a closed set of metadata primitives; a test fails if any content-bearing field is added; telemetry sits on the persist bus **after** persist-redaction (so §6's "redaction before telemetry" holds literally — redaction is simply a no-op on a content-free record, NOT an "exemption" a later author can abuse). Reconciles spec §6 line 196 / §11. **Runtime enforcement (review round-2):** a TS `interface` is compile-time only, so the sink boundary uses a **key-whitelist serializer** (only the known `TurnRecord` keys are emitted; an accidental extra field is dropped, not shipped) + the negative test — that combination is what makes "structural" true at runtime, not the type alone. The plan pins the serializer. 内容自由是**结构性**约束(封闭原语集 + 负测试 + sink 边界的 key 白名单序列化器)。
- **`sessionId` channel (LOW-1):** adopted ids (`loadSession`/`resume`/`fork`) are client-supplied and land verbatim; recorded as a known channel — an operator wanting opacity can hash it (a config toggle, deferred).
- **Operator-locked config** (§6) — `_meta` cannot touch telemetry.
- **HTTPS-required + fail-safe validation** (§5/§6) — no cleartext telemetry on a routable interface; misconfig fails closed at startup.

## 10. Review record — round 1 (independent adversarial) / 复审记录——第 1 轮

An independent adversarial subagent attacked the spec against the shipped code. Verdict: **NOT sound as originally written** — the core seam premise and the headline data source both failed. All findings folded:

- **CRITICAL-1 (seam premise false)** — settle is a return value, not a connection send → added Seam B (session-layer lifecycle-emit, optional/default-absent); rewrote "engine unaware" to "reducer/consumer unaware, session-manager gains a narrow optional emit". §2. FIXED.
- **CRITICAL-2 (cost not in settle)** — extend `TurnSettle` with `costUsd` (+`model`) from the result the reducer already has; drop the frame-scrape. §4. FIXED.
- **HIGH-3 (model source)** — from the extended settle, not the (non-existent) init frame. §4. FIXED.
- **HIGH-4 (sync forecloses async stages)** — all hooks now `Promise`-returning + per-stage timeout. §3. FIXED.
- **HIGH-5 (client-egress vs sink-content)** + **HIGH-6 (raw-audit)** — egress/persist split; persisters opt into raw vs persist-redacted; raw-audit recorded as expressible-but-deferred. §2/§8. FIXED.
- **MEDIUM-1 (content-free exemption footgun)** — made structural (closed type + test) + reconciled §6 (after-redaction, no "exemption"). §9. FIXED.
- **MEDIUM-2 (hand-rolled OTLP)** — use the OTEL SDK exporter; metrics for counters (spec §7 names) + log for the event; decision recorded. §5. FIXED.
- **MEDIUM-3 (frame-inference fragility + no flush)** — lifecycle-emit removes the frame-inference; flush wired into shutdown. §4/§5. FIXED.
- **MEDIUM-4 (silent scope cut)** — `tools{name:count}`/`numTurns`/`retries` restored. §4. FIXED.
- **LOW-1/2/3/4** — sessionId channel noted; ttft pinned; env-only wording; telemetry added to §6's operator-locked list. FIXED.
- **Attacked-and-SOUND (kept):** `emit`-never-awaits composition · HTTPS + fail-safe validation · operator-locked-via-env · zero-cost-when-absent at the agent/front-end factory.

## 11. Review record — round 2 (re-verification) / 复审记录——第 2 轮

The same reviewer re-checked v2 against the code. Verdict: "**substantially more sound** — CRITICAL-1's false premise honestly corrected; HIGH-4/5/6 + MEDIUM-1/2/4 genuinely resolved" — but caught that the CRITICAL-2 fix **repeated the error class one layer down** (data at `handleResult` ≠ data at Seam B on the long-lived primary path). All round-2 gating items now folded:

同一复审者对 v2 复检。结论:「明显更稳健」——但 CRITICAL-2 的修法在长命主路径上把「源头有 ≠ 发射点有」的错又犯了一层。round-2 gating 已全部纳入:

- **R2-1 (error turns throw past the emit)** — emit moved to a `try/finally` with a synthesized error `TurnOutcome`. §2/§7. FIXED.
- **R2-2 (cancelled turns carry no usage → schema violation)** — `TurnRecord.usage` made OPTIONAL; a cancelled/error record has stopReason+timing+tools, no usage. §4. FIXED.
- **R2 delivery gap (long-lived discards cost/model at the `PromptResponse` boundary)** — the fix is a **`TurnOutcome` delivery-channel** change (widen `SessionRuntime.submit` + thread every `settleActive`/`boundarySettle` site), not "just add a field"; spelled out. §4. FIXED.
- **R2-3 (`numTurns` mis-sourced to the egress path)** — routed via the settle channel (add `num_turns` to `SdkResultMessage`); egress only tallies `ttft`/`tools`. §4. FIXED.
- **R2-4 (settle-test blast radius understated)** — §7 now states the 5 strict `toEqual` settle assertions in `reducer.test.ts` MUST be updated (not "stays green"). FIXED.
- **R2-5 (minor, pinned for the plan):** the flush-handle plumbing up to `runServer`/stdio shutdown (§5), the persist-bus copy timing (§8, only matters when audit lands), and the key-whitelist serializer that makes content-free structural at runtime (§9) — all pinned in the design, to be nailed in the implementation plan.

Consensus reached with the reviewer: with R2-1..R2-4 folded, the design is **sound + feasible to plan**.

## 12. As-built — what shipped / 已实现现状

Implemented per [`plan/2026-07-07-governance-pipeline-telemetry.md`](plan/2026-07-07-governance-pipeline-telemetry.md) in 4 phases, each with an independent adversarial code review to consensus before commit. Full suite green (379 tests); the stdio agent + every pre-existing suite unchanged when telemetry is off.

已按计划分 4 phase 实现,每 phase 独立对抗复审至共识后提交。全套件绿;遥测关闭时 stdio agent 与所有既有套件零改变。

**File-by-file (src/pipeline/ unless noted):**
- `types.ts` — `Capability`/`MiddlewareStage`/`TurnContext`/`Pipeline` (§3); `TurnOutcome` re-export.
- `pipeline.ts` — `createPipeline` (tier-ordered async runner, per-stage timeout, fail-policy) + `emptyPipeline`.
- `connection.ts` — Seam-A decorator (`wrapConnection`): sessionId-keyed ctx tally (tools from `_meta.claudeCode.toolName`, ttft from first real text chunk), onFrame transform/drop, permission decide.
- `record.ts` — closed `TurnRecord` + `TelemetrySink` + `serializeTurnRecord` key-whitelist.
- `telemetry.ts` — the `observe` stage building one record per turn at settle.
- `sink.ts` — `createBufferedSink` (fail-open, bounded ring drop-oldest-counted, serialized flush, unref'd flusher).
- `config.ts` — `readTelemetryConfig` + `telemetryEnabledFor` + `telemetryConfigError`.
- `otel-sink.ts` / `http-sink.ts` — the OTEL (metrics + OTLP log) and HTTP/NDJSON exporters (network I/O shells, coverage-excluded; the HTTP fetch is `AbortSignal.timeout`-bounded).
- `index.ts` — `buildTelemetryPipeline(cfg, transport)` assembly + flush/dispose handles.
- `reducer/{types,reduce}.ts` — `TurnSettle`/`SdkResultMessage` grew cost/model/numTurns (frames verbatim); `message_start` model write guarded by `topLevel`.
- `consumer.ts` — `SessionRuntime.submit` widened to `Promise<TurnOutcome>`; every settle site threaded (boundarySettle leaves cost/numTurns absent — CRITICAL-1).
- `session.ts` — Seam-B lifecycle-emit in `prompt` (try/finally, synthesized error outcome, guarded emit, sessionId-keyed activeCtx).
- `frontend/{server,stdio}.ts` — fail-closed enforce (gated on `telemetryEnabledFor`) + pipeline injection + bounded flush-on-shutdown.

**§6 config-semantics decision (as-built, user-ratified):** "telemetry enabled" = the mode permits the transport **AND** a sink endpoint is configured. A **missing** endpoint = not configured = **off** (a bare default `server`/stdio boots telemetry-free — no forced-on). A **present-but-invalid** endpoint (malformed, or cleartext without `_ALLOW_INSECURE`) is the misconfig that fails closed at startup. This refines the round-1 "default-on in server" wording: the default *mode* is `server`, but telemetry only actually runs once an operator opts in with an endpoint. (An adversarial reviewer read "default-on" as "server must configure telemetry or refuse to boot"; the user chose the boot-telemetry-free semantics to avoid bricking existing deployments.)

**Known limitations (deferred, documented in-code):**
- **Steer concurrent-ctx tally skew** (session.ts): `activeCtx` is one slot per sessionId, so under a steer two concurrent same-session turns cannot be tally-attributed apart (ACP frames carry no turn id). A turn-accurate tally must be driven from the consumer. `stopReason`/usage/cost are unaffected (they ride the settle outcome, not the tally).
- **`transport:"ws"` for HTTP/SSE server clients** (frontend/server.ts): the one AcpServer factory can't tell ws from streamable-HTTP, so server-mode records are stamped `ws`. Needs transport plumbing through `AcpServer`.
- **Out of this slice** (per §8): redaction/DLP, audit, policy, budget, file sink, Form-B shim — the async capability-tiered interface + egress/persist split host them as "add a stage".
