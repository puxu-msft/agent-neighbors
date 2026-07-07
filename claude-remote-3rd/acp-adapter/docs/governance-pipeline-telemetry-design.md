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
- **Seam B — a narrow lifecycle-emit from the session-manager** (`session.ts` `prompt`): calls `pipeline.onTurnStart(ctx)` before `runtime.submit`/`driveTurn` and `pipeline.onTurnSettle(ctx, settle)` after it returns. **This is the honest correction:** the reducer/consumer stay unaware, but the **session-manager layer gains one optional, default-absent lifecycle-emit call** (an injected optional `pipeline`, undefined → the two calls are no-ops → zero behaviour change, exactly like the `registry`/`ServerHooks` injection). 接缝 B:session-manager 的窄生命周期发射(`prompt` 前后各一调用);可选、默认不存在→no-op,与 `registry` 注入同纪律。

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
  onTurnStart?(ctx: TurnContext): Promise<void>;
  onTurnSettle?(ctx: TurnContext, settle: TurnSettle): Promise<void>;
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

An `observe` persister. One record per turn at `onTurnSettle`. **The settle is extended to carry what the record needs (fixes CRITICAL-2 + HIGH-3):**

**扩展 settle 以携带记录所需(修 CRITICAL-2 + HIGH-3):** `TurnSettle` grows `costUsd?` and `model?`, both already known to the reducer at the `result` (`handleResult`, reduce.ts:572-587 has `msg.total_cost_usd` + `state.lastAssistantModel`). This is a small, additive, engine-core change to `TurnSettle`/`toResponseUsage` (NOT to the frame mapping — `reduce.ts`'s frame output is verbatim; only the settle struct grows), verified against the settle/golden tests. Telemetry then reads cost+model from `onTurnSettle` — no fragile frame-scrape (which mis-fires on orphan/cancelled results, review MEDIUM-3). `ttft`, `tools{name:count}`, and `numTurns` come from `TurnContext` the pipeline tallies on the egress-copy path.

```ts
interface TurnRecord {              // CONTENT-FREE by construction (§9) — closed set of metadata primitives
  schemaVersion: 1;
  ts: string;                       // ISO-8601, settle time
  sessionId: string;                // NB: adopted ids are client-supplied (§9 LOW-1)
  transport: "stdio" | "ws" | "http";
  model?: string;                   // from the extended settle
  stopReason: string;
  usage: { inputTokens; outputTokens; cacheReadTokens; cacheWriteTokens; totalTokens; costUsd?: number };
  timing: { ttftMs?: number; durationMs: number };
  tools: Record<string, number>;    // tool NAME → call count (names are not content) — spec §7, restored
  numTurns?: number;                 // spec §7, restored
  retries?: number;                  // spec §7, restored if cheaply available at the result; else omitted + noted
}
```

**`ttft` definition (fixes LOW-2):** the first **`agent_message_chunk` that is a real assistant TEXT token** — NOT `agent_thought_chunk` (thinking) and NOT a Tier-4 `eventChunk` (frames.ts:77-83). Pinned so ttft is unambiguous. **Scope restored (MEDIUM-4):** `tools{name:count}`/`numTurns`/`retries` from spec §7 are back in (content-free, operator-useful); the earlier omission was an un-flagged cut.

## 5. The sink — OTEL + HTTP / sink

```ts
interface TelemetrySink { emit(record: TurnRecord): void; flush(): Promise<void>; }
```

- **Use the OTEL JS SDK's OTLP/HTTP exporter, NOT a hand-rolled wire (fixes MEDIUM-2, `battle-tested-over-hand-rolled`).** Decision (logs-vs-metrics, reconciling spec §7 which named metric ids): emit the **counters** (tokens, cost) as OTEL **metrics** with the binary's names (`claude_code.token.usage`, `claude_code.cost.usage`, `claude_code.active_time` per spec §7) + attributes (model/transport/stopReason), and the **per-turn event** (ttft/duration/tools) as an OTLP **log record**. Both via `@opentelemetry/exporter-*-otlp-http` (add as a dep; pin the latest stable). Rationale recorded so the plan doesn't re-litigate. 用 OTEL SDK 的 OTLP/HTTP exporter、不手搓;counter 走 metric(用二进制的 metric 名)、per-turn 事件走 log。
- **HTTP sink:** batch-POST NDJSON (`TurnRecord`/line) to the endpoint, bearer/header from config, **HTTPS required** (cleartext refused unless `..._ALLOW_INSECURE=1`).
- **Fail-open + bounded ring buffer:** `emit` never throws/awaits the network; a background flusher batches + retries with backoff; overflow → **drop-oldest + counted** (surfaced as a periodic diagnostic). A dead collector degrades telemetry only. `emit` never awaiting + `onTurnSettle` returning immediately compose correctly (review positive).
- **flush-on-shutdown (fixes MEDIUM-3):** `sink.flush()` is wired into the server SIGTERM/SIGINT handler (frontend/server.ts) BEFORE `process.exit`, and the stdio exit path — so a clean shutdown doesn't drop the last N records. Hard-crash loss is accepted (fail-open telemetry). 清关时 flush;硬崩溃丢失可接受。

## 6. Config — operator-locked, env-only / 配置

Telemetry config is **operator-locked** — never client-overridable via `_meta` (a tenant must not silence/redirect its own telemetry, spec §6). **Added decision (review LOW-4):** telemetry joins spec §6's operator-locked enumeration (policy/budget/audit/redaction/shim → + telemetry). **env-only** (review LOW-3: `config.ts` `readConfig` is env-only; no file/flag layer to "mirror"):

- `CLAUDE_ACP_TELEMETRY` = `off | server | all` (default `server`).
- `CLAUDE_ACP_TELEMETRY_SINK` = `otlp | http` (+ future `file`), `..._OTLP_ENDPOINT` / `..._HTTP_ENDPOINT`, `..._HEADERS` (`k=v,k=v`), `..._ALLOW_INSECURE`, `..._BUFFER_MAX`.
- **Fail-closed at startup** if enabled with no/invalid endpoint (a `serverConfigError`-style pure validator; a misconfigured operator learns immediately). 启用但端点缺失/非法→启动即 fail-closed。

## 7. Testing strategy / 测试策略

- **Pipeline unit:** ordering (persist-transform before persisting-observe; decide-first; raw-copy opt-in), fail-policy (observe throw→fail-open pass-through; transform/decide throw or timeout→fail-closed), async composition, zero-cost-when-absent (micro-benchmark), scratch isolation.
- **Lifecycle-emit (Seam B):** a `prompt()` through the manager with a fake pipeline fires `onTurnStart` then `onTurnSettle(settle-with-cost+model)` exactly once per turn; cancelled/error turns still fire `onTurnSettle`; NO pipeline → no calls (zero behaviour change vs the shipped session tests).
- **Settle extension:** `TurnSettle` now carries `costUsd`/`model` from the result; golden/neutral-compat/gap-8 stay green (frame output unchanged); a settle test asserts cost+model populated.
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

- **Content-free is STRUCTURAL, not a per-author judgment (fixes MEDIUM-1).** `TurnRecord` is a closed set of metadata primitives; a test fails if any content-bearing field is added; telemetry sits on the persist bus **after** persist-redaction (so §6's "redaction before telemetry" holds literally — redaction is simply a no-op on a content-free record, NOT an "exemption" a later author can abuse). Reconciles spec §6 line 196 / §11. 内容自由是**结构性**约束(封闭原语集 + 测试),遥测在 persist-redaction 之后(§6 字面成立、非「豁免」)。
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
