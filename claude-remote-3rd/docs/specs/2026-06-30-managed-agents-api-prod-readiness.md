# Spec — `managed-agents-api` production-readiness residue (single-node, Role-4-preserving)
# 规格 —— `managed-agents-api` 生产就绪残差（单节点、保留 Role-4）

**Status:** Phases 1-2 **shipped** + Phase 3 partial, 2026-07-01 ([ADR-023](../decisions/2026-06-30-ma-sqlite-persistence.md); P0-1/2/3 + P1-4/6/7/8 + P2-10 + P2-11-shape-verified; commits `57ae4dd`→HEAD; P1-5 / P2-8 / P2-9 deferred by scope — see each item) · **Extends:** [`docs/decisions/2026-06-29-production-hardening.md`](../decisions/2026-06-29-production-hardening.md) (ADR-017…020) and its North Star · **Durability bar:** [`2026-06-27-restructure-and-maturation.md`](2026-06-27-restructure-and-maturation.md) ADR-013 (unchanged) · **Convention:** bilingual, English paragraph first then Chinese; code/trees/tables stay technical.

> This spec builds on ADR-017…020. It measures `managed-agents-api` against the posture those ADRs already declared — *a correct local single-machine backend, hardened to run reliably as a real service, not multi-tenant / not horizontally scaled* — and specifies the **residue** that crosses that bar yet is unmet. **One deliberate supersession:** Phase 1 replaces ADR-020's jsonl+catalog persistence *mechanism* with embedded SQLite (the durability bar is kept; only the storage substrate changes), recorded as **ADR-023** at plan time (see §7); ADR-017/018/019 and ADR-013's bar are untouched. Other new decisions are recorded inline (§6, §7).
>
> 本规格构建于 ADR-017…020。它以那几条 ADR 已声明的定位——*正确的本地单机后端、硬化到能作为真服务可靠运行、非多租户、非水平扩展*——为基线，衡量 `managed-agents-api`，只规定越过门槛却未达成的**残差**。**一处有意取代:** Phase 1 用嵌入式 SQLite 取代 ADR-020 的 jsonl+catalog 持久化*机制*(durability 门槛不变、只换底座),plan 阶段记为 **ADR-023**(见 §7);ADR-017/018/019 与 ADR-013 门槛不动。其余新决策就地记录(§6、§7)。

---

## 1. Goal & non-goals / 目标与非目标

**Goal.** Make `managed-agents-api` hold the durability and operability bar its own decision records already claim. Concretely: the MA resource catalog (agents / environments / sessions) and its per-session event log actually **survive a process restart** in a real entrypoint; identifiers stay unique across restarts; a reloaded session is either driveable or honestly terminated; and an abandoned session does not leak a `claude` child. Everything else in this spec is secondary hardening that keeps the backend honest under sustained single-machine operation.

**目标。** 让 `managed-agents-api` 真正守住它自己决策记录已宣称的durability与可运维门槛。具体:MA 资源 catalog(agents / environments / sessions)与其 per-session 事件日志,在真入口下**真的扛得住进程重启**;标识符跨重启保持唯一;重载的 session 要么可驱动、要么诚实地 terminated;弃用的 session 不泄漏 `claude` 子进程。本规格其余项是次级硬化,让后端在持续单机运行下保持诚实。

**Non-goals (decided-out, cite the ADR — do not relitigate).** / **非目标(已裁定,引 ADR——不翻案)。**

- **Client authentication / multi-tenancy / per-resource ownership / tenant-scoped listing.** ADR-018: auth stays a no-op (load-bearing for Role-4); the perimeter is bind-address + limits. The store is single-tenant by charter. / 客户端鉴权 / 多租户 / 资源归属 / 租户级 list。ADR-018:auth 保持 no-op(Role-4 承重);周界靠绑定地址 + 上限。store 按章程单租户。
- **A `/metrics` endpoint or any Prometheus/OTel dependency.** ADR-017: zero-dependency counters inside `/healthz` are the chosen telemetry bar. / `/metrics` 端点或任何 Prometheus/OTel 依赖。ADR-017:零依赖计数器进 `/healthz` 即选定遥测门槛。
- **Per-IP rate limiting.** ADR-018: a loopback single-client surface does not need it. / per-IP 限流。ADR-018:loopback 单客户端面无需。
- **Horizontal scale / networked datastore / stateless processes.** North Star: single-machine by choice. The in-process `live` map + SSE subscribers stay process-local. *(A networked shared store — Redis/Postgres server — is the non-goal; an embedded in-process SQLite file is single-machine and therefore **in-scope** as a future engine — see §7.)* / 水平扩展 / 联网数据存储 / 无状态进程。北极星:主动单机。进程内 `live` + SSE 订阅者保持进程本地。*(被排除的是联网共享存储——Redis/Postgres server;嵌入式进程内 SQLite 文件属单机、故作为未来引擎**在范围内**——见 §7。)*
- **TLS termination in-process.** The loopback bind is the perimeter (ADR-018); exposure is a reverse-proxy concern, not application code. / 进程内 TLS 终止。loopback 绑定即周界(ADR-018);暴露是反代的事、非应用代码。
- **Killing the orchestrator-spawned worker on shutdown.** ADR-019: the lease-reclaim queue owns worker-death recovery. / 关停时强杀 orchestrator spawn 的 worker。ADR-019:租约回收队列主管 worker 死亡恢复。

---

## 2. Baseline already shipped (do not re-do) / 已交付基线(勿重做)

ADR-017 (structured JSONL logger + `x-request-id` correlation + `/healthz`·`/readyz` + counters), ADR-018 (default `127.0.0.1` bind + body/event-batch/session/SSE limits + crash guards), ADR-019 (`installLifecycle` graceful shutdown), ADR-020 (MA events as per-session append-only `events/<sid>.jsonl`, O(1) synchronously durable; catalog atomic temp+rename + corrupt-recovery). The residue below sits **on top of** ADR-017/018/019 and does not touch them. **ADR-020 is the one exception:** Phase 1 supersedes its jsonl+catalog *mechanism* with embedded SQLite (§7 / ADR-023) while preserving its synchronous-durability *bar* (ADR-013).

ADR-017(结构化 JSONL 日志 + `x-request-id` 关联 + `/healthz`·`/readyz` + 计数器)、ADR-018(默认绑 `127.0.0.1` + body/event-batch/会话/SSE 上限 + crash guard)、ADR-019(`installLifecycle` 优雅关停)、ADR-020(MA 事件改 per-session append-only `events/<sid>.jsonl`、O(1) 同步durable;catalog 原子 temp+rename + 损坏恢复)。下列残差**叠加**在 ADR-017/018/019 之上、不动它们。**ADR-020 是唯一例外:** Phase 1 用嵌入式 SQLite 取代其 jsonl+catalog *机制*(§7 / ADR-023),同时保留其同步 durability *门槛*(ADR-013)。

---

## 3. Residue / 残差

Each item: **the gap (verified at file:line)** → **why it crosses the declared bar** → **acceptance criteria** (testable, intent-level; the *how* is for the plan).

每项:**缺口(已在 file:line 核实)** → **为何越过已声明门槛** → **验收标准**(可测、意图级;*怎么做*留给 plan)。

### P0 — durability/correctness defects against the "survives restarts" bar / 违反「扛得住重启」门槛的durability·正确性缺陷

**P0-1. MA durability is never wired into a real entrypoint.** / **MA durability 从未接线进真入口。**
The `Store` supports synchronous on-disk durability only when constructed with a `dataDir` ([`managed-agents-api/core/store.ts:40`](../../managed-agents-api/core/store.ts#L40)). But neither real entrypoint passes one: [`managed-agents-api/main.ts:26`](../../managed-agents-api/main.ts#L26) calls `buildServer({ claudeArgv })`, and [`compose/server.mjs:32`](../../compose/server.mjs#L32) calls `buildMa({ claudeArgv, engine })` — both omit `dataDir`. So in production the MA catalog and event log are pure in-memory; the ADR-013/ADR-020 durability mechanism is dead code outside tests. *Why it crosses the bar:* ADR-013 makes "survives restarts (persistence)" a defining property of the stack; an entrypoint that never persists silently fails it. *Acceptance criteria:* (a) the real entrypoints (`bun run start` and the composed listener) persist MA agents/envs/sessions/events by default via the Phase-1 SQLite store (§7); (b) persistence is **on by default** with an operator-configurable data dir (created if absent) plus an explicit **ephemeral/in-memory mode** for tests/CI; (c) an automated test creates resources, restarts a fresh server over the same dir, and reads resources + event history back.

`Store` 仅在构造时给 `dataDir` 才有同步落盘durability,但两个真入口都不传:`main.ts:26` 是 `buildServer({ claudeArgv })`,`compose/server.mjs:32` 是 `buildMa({ claudeArgv, engine })`——都漏掉 `dataDir`。故生产中 MA catalog 与事件日志纯在内存;ADR-013/020 的durability机制在测试外是死代码。*为何越界:* ADR-013 把「扛得住重启(持久化)」立为本栈定义性属性;一个从不持久化的入口静默地违反了它。*验收:*(a)真入口(`bun run start` 与合成 listener)默认经 Phase-1 SQLite 存储(§7)持久化 MA agents/envs/sessions/events;(b)持久化**默认开**、数据目录可由运维配置(缺失即创建),另有显式 **ephemeral/内存模式**供测试/CI;(c)自动化测试:建资源 → 同目录重启全新 server → 读回资源 + 事件历史。

**P0-2. Identifiers are not unique across restarts/instances.** / **标识符跨重启/实例不唯一。**
`makeIdGen` mints `<prefix>_<salt><base36-zero-padded-counter>` from a counter that resets to 0 on every construction ([`managed-agents-api/core/ids.ts:5-8`](../../managed-agents-api/core/ids.ts#L5)); `main.ts` passes no `salt`, so it defaults to `"loc"` ([`routes/server.ts:46`](../../managed-agents-api/routes/server.ts#L46)). After a restart the counter restarts at 0 and re-mints `agent_loc00000001`, `session_loc00000001`, … — colliding with ids already persisted (once P0-1 lands) and guaranteeing collisions across any two instances sharing a dir. *Why it crosses the bar:* durability is meaningless if a restart overwrites prior resources by id collision. *Acceptance criteria:* (a) ids are **ULID** — globally unique without per-process seed bookkeeping, so no restart/instance collision; (b) the id source (clock/entropy) is injectable so tests stay deterministic without a fixed counter; (c) a test asserts no id collision across a restart boundary. *(ULID is wire-free — MA ids are opaque to the SDK — and its sortability also helps future cursor pagination.)*

`makeIdGen` 是 `salt + 从0自增计数器`;`main.ts` 不传 `salt`、默认 `"loc"`。重启后计数器从 0 重启、重新生成 `agent_loc00000001`…——与已持久化 id(P0-1 落地后)碰撞,且任何两个共享目录的实例必撞。*为何越界:* 若重启会因 id 碰撞覆盖既有资源,durability 即无意义。*验收:*(a)id 改用 **ULID**——无需 per-process seed 簿记即全局唯一,故无重启/实例碰撞;(b)id 源(时钟/熵)可注入,使测试无需固定计数器仍确定;(c)测试断言跨重启边界无 id 碰撞。*(ULID 不影响 wire——MA id 对 SDK 不透明——其有序性也利于未来 cursor 分页。)*

**P0-3. No boot reconciliation: a reloaded live session is un-driveable.** / **无 boot 对账:重载的活动 session 不可驱动。**
`Store.load()` rebuilds the maps verbatim with no status reconciliation (verified: no `terminated`/`reconcile`/`orphan` logic in [`core/store.ts`](../../managed-agents-api/core/store.ts)), and `buildServer` does not reconcile either. A session persisted as `running`/`idle` reloads with that status but **no `live` entry and no `claude` child** (the child died with the old process). `POST …/events` then falls to `if (!l) return 404` ([`routes/server.ts:316`](../../managed-agents-api/routes/server.ts#L316)) — a session the catalog says exists and is "running" that cannot be driven and is not honestly terminated. *Why it crosses the bar:* this is the boot-side complement of ADR-019's shutdown contract; without it, persistence resurrects zombies. *Acceptance criteria:* (a) on load, any cloud-backed session whose runtime is gone is transitioned to a terminal, honest status and a `session.status_terminated` event is recorded so a reconnecting client observes closure; (b) bridge-backed sessions follow the lease-reclaim contract (ADR-013/019), not this path; (c) a test persists a `running` session, restarts, and asserts the reloaded session reports terminal status and that driving it returns a documented terminal response (not a bare 404 "not found").

`Store.load()` 原样重建 maps、无状态对账(已核:`core/store.ts` 无 `terminated`/`reconcile`/`orphan` 逻辑),`buildServer` 也不对账。持久化为 `running`/`idle` 的 session 以该状态重载,但**无 `live` 条目、无 `claude` child**(child 随旧进程死)。`POST …/events` 落到 `if(!l) return 404`——catalog 说存在且「running」、却驱动不了也未诚实 terminated。*为何越界:* 这是 ADR-019 关停契约的 boot 侧补集;缺它,持久化会复活僵尸。*验收:*(a)load 时,任何运行态已消失的 cloud session 转入终态、诚实状态,并记一条 `session.status_terminated` 事件,使重连客户端观察到闭合;(b)bridge session 走租约回收契约(ADR-013/019)、不走此路;(c)测试:持久化一个 `running` session → 重启 → 断言重载 session 报终态、且驱动它返回文档化的终态响应(而非裸 404「不存在」)。

### P1 — service-hardening, in-scope, not ADR-decided / 服务硬化、域内、ADR 未裁定

**P1-4. Idle cloud sessions leak `claude` children.** / **空闲 cloud session 泄漏 `claude` child。**
A cloud `Session` holds its `Bun.spawn`ed child until `archive` or crash ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)); there is no idle timeout. An abandoned session (client disconnects, never archives) keeps a child and a `live` entry indefinitely, counting against `MA_MAX_SESSIONS`. *Acceptance criteria:* (a) a cloud session idle (no inbound event, no agent output) beyond an operator-configurable timeout is terminated like an archive (child stopped, `live` released, `session.status_terminated` emitted, status persisted); (b) the timeout is disable-able; (c) a test drives an idle session past a short configured timeout and asserts termination + child stop + session-cap release.

cloud `Session` 持其 `Bun.spawn` child 至 `archive` 或 crash;无 idle 超时。被弃 session(客户端断连、从不 archive)无限期占着 child 与 `live` 条目、计入 `MA_MAX_SESSIONS`。*验收:*(a)cloud session 空闲(无 inbound 事件、无 agent 输出)超过运维可配超时即按 archive 终止(停 child、释放 `live`、发 `session.status_terminated`、持久化状态);(b)超时可关闭;(c)测试:驱动一个空闲 session 越过短配置超时,断言终止 + 停 child + 释放会话额度。

**P1-5. The tool-executing child inherits the full parent environment.** / **执行工具的子进程继承全量父环境。** — **DEFERRED (user decision, 2026-07-01):** functionality takes precedence; this external-attack hardening waits for an explicit future need (per the `objective-over-security` principle). Not in Phase 2. / **已推迟(用户决定,2026-07-01):** 功能优先;这项针对外部主动侵害的硬化留待未来用户明确需要时再加(依 `objective-over-security` 原则)。不进 Phase 2。
`Session.start` spawns with `env: { ...process.env }` ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)). The child runs real `claude` with tool execution; any secret in the server's environment is reachable by agent tool calls. ADR-018 hardened the *network* perimeter, not subprocess env hygiene; the RE report itself warns org keys must stay off a worker host ([`reverse-engineering/managed-agents-third-party-server.md`](../../managed-agents-api/reverse-engineering/managed-agents-third-party-server.md)). *Acceptance criteria:* (a) the child receives an explicitly composed environment (PATH + what `claude` needs + an operator allowlist), not a blanket `process.env` copy; (b) the allowlist is documented and configurable; (c) a test asserts a sentinel non-allowlisted env var set on the server is absent from the child's environment.

`Session.start` 以 `env:{...process.env}` spawn。child 跑真 `claude`、执行工具;server 环境里任何密钥都可被 agent 工具触达。ADR-018 硬化的是*网络*周界、非子进程 env 卫生;RE 报告自身警告 org key 不能落 worker 主机。*验收:*(a)child 收到显式组装的环境(PATH + `claude` 所需 + 运维白名单),而非整份 `process.env` 拷贝;(b)白名单有文档、可配;(c)测试:在 server 上设一个非白名单哨兵 env,断言它不在 child 环境里。

**P1-6. No deployment artifact for running as a service.** / **无作为服务运行的部署物。**
There is no Dockerfile, no service unit, and no documented "run as a long-lived service" recipe for `managed-agents-api` (none found under the repo). "Run reliably as a real service on that machine" (North Star) implies a reproducible run target. *Acceptance criteria:* (a) a documented, reproducible way to run the backend as a long-lived local service (container image and/or a service-unit example), wiring the persistence dir (P0-1), bind address (ADR-018), and `claude` argv; (b) the recipe is referenced from the module README; (c) liveness/readiness probes (ADR-017) are wired into the run target's health check.

仓库内无 Dockerfile、无服务单元、无「作为长驻服务运行」的文档配方。「在该机器上作为真服务可靠运行」(北极星)隐含一个可复现的运行目标。*验收:*(a)一份文档化、可复现的长驻本地服务运行方式(容器镜像和/或服务单元样例),接线持久化目录(P0-1)、绑定地址(ADR-018)、`claude` argv;(b)配方被模块 README 引用;(c)健康探针(ADR-017)接入运行目标的 health check。

**P1-7. Standalone `/readyz` does not probe dependencies.** / **standalone `/readyz` 不探依赖。**
In the standalone MA server, `/readyz` is identical to `/healthz` ([`routes/server.ts:94`](../../managed-agents-api/routes/server.ts#L94)) — it reports "ok" without checking whether `claude` is on PATH or the data dir is writable. (The composed listener has a degraded check, but only for MA-adapter reachability, not for these dependencies — [`compose/server.mjs:41`](../../compose/server.mjs#L41).) *Acceptance criteria:* (a) `/readyz` reflects whether the backend can actually serve a turn: at minimum `claude` resolvable on PATH and (when persistence is on) the data dir writable; (b) readiness failure returns a non-2xx so an orchestrator probe can act; (c) liveness `/healthz` stays decoupled (process-up only); (d) a test forces an unready condition and asserts `/readyz` degrades while `/healthz` stays ok.

standalone MA server 里 `/readyz` 与 `/healthz` 相同——报「ok」却不查 `claude` 是否在 PATH、数据目录是否可写。(合成 listener 有 degraded 检查,但只查 MA-adapter 可达、非这些依赖。)*验收:*(a)`/readyz` 反映后端是否真能服务一个回合:至少 `claude` 在 PATH 可解析、(开持久化时)数据目录可写;(b)readiness 失败返回非 2xx,使 orchestrator 探针可动作;(c)liveness `/healthz` 保持解耦(仅进程存活);(d)测试:制造一个 not-ready 条件,断言 `/readyz` degrade 而 `/healthz` 仍 ok。

**P1-8. The archive path emits no terminal event, leaking SSE subscribers.** / **archive 路径不发终态事件,泄漏 SSE 订阅者。**
`POST …/sessions/{id}/archive` sets `status="terminated"`, persists, and calls `l.session.stop()` ([`routes/server.ts:262-271`](../../managed-agents-api/routes/server.ts#L262)), but `Session.stop()` only kills the child — it does **not** emit `session.status_terminated` ([`cloud-driver/session.ts:255`](../../managed-agents-api/cloud-driver/session.ts#L255); the emitting path is `terminate()` at `:247`, which `stop()` bypasses). An SSE subscriber's `push` closure self-cleans (clears the 15s heartbeat interval, deregisters, closes the stream) **only** when a `session.status_terminated` event flows through subscribers ([`routes/server.ts:298`](../../managed-agents-api/routes/server.ts#L298)). So a client streaming a session that is then archived never receives closure and its interval+closure are retained until its own `req.signal` abort fires ([`routes/server.ts:303`](../../managed-agents-api/routes/server.ts#L303)) — a client that simply stops reading without aborting leaks. This is distinct from P1-4: P1-4 covers the abandoned-but-never-archived case; this covers the explicit-archive case. *Acceptance criteria:* (a) archiving a session with live SSE subscribers emits `session.status_terminated` through `subscribers` (or directly drains them) so every stream closes deterministically, not only on client abort; (b) the emitted terminal event is consistent with the normal-termination path a client already handles; (c) a test opens an SSE stream, archives the session, and asserts the stream receives a terminal event and closes (heartbeat interval cleared).

`POST …/sessions/{id}/archive` 置 `status="terminated"`、持久化、调 `l.session.stop()`,但 `Session.stop()` 只杀 child——**不**发 `session.status_terminated`(发射路径是 `terminate()`,`stop()` 绕过它)。SSE 订阅者的 `push` 闭包仅在 `session.status_terminated` 流经 subscribers 时自清(清 15s 心跳 interval、注销、关流)。故一个正在 stream 的客户端在 session 被 archive 后永远收不到闭合,其 interval+闭包被保留至自身 `req.signal` abort 触发——一个只停止读取却不 abort 的客户端会泄漏。这与 P1-4 不同:P1-4 管「被弃但从未 archive」,本项管「显式 archive」。*验收:*(a)archive 一个有活动 SSE 订阅者的 session 时,经 `subscribers` 发 `session.status_terminated`(或直接 drain),使每条流确定性关闭、而非仅靠客户端 abort;(b)所发终态事件与客户端已处理的正常终止路径一致;(c)测试:开一条 SSE 流 → archive session → 断言流收到终态事件并关闭(心跳 interval 已清)。

### P2 — polish, in-scope, lower priority / 打磨、域内、较低优先

**P2-8. Boundary input is parsed as `any` with no schema.** / **边界输入按 `any` 解析、无 schema。** — **DEFERRED 2026-07-01:** tightening validation risks the Role-4 SDK compat the stack prioritizes (lenient coercion is currently *more* compatible, and Zod would break zero-dep); revisit on a concrete malformed-input problem. / **已推迟:** 收紧校验有损 Role-4 SDK 兼容(当前宽松强转反而更兼容,Zod 破零依赖);遇到具体畸形输入问题再议。
`readJson` returns `any` ([`routes/server.ts:62`](../../managed-agents-api/routes/server.ts#L62)); request/event field access is unchecked. *Acceptance criteria:* request bodies and inbound events are validated against an explicit schema at the boundary, rejecting malformed shapes with a precise `invalid_request_error` instead of silently coercing (e.g. a malformed `user.message` content shape today yields empty text rather than an error). The validation must keep the Role-4 tolerance the SDK relies on (accept both the bare-string and object forms already handled for `model`/`agent`/`content`).

`readJson` 返回 `any`;请求/事件字段访问无校验。*验收:* 请求体与 inbound 事件在边界按显式 schema 校验,畸形形状以精确 `invalid_request_error` 拒绝、而非静默强转(如今天畸形的 `user.message` content 产空文本而非报错)。校验须保留 SDK 依赖的 Role-4 容忍(接受已对 `model`/`agent`/`content` 处理的裸串与对象两种形态)。

**P2-9. The body-size guard is bypassed without `content-length`.** / **无 `content-length` 时 body 守卫被绕过。** — **DEFERRED 2026-07-01:** bounding a chunked hostile body is external-attack hardening (same class as P1-5); deferred by user's functionality-first / defer-external-attack steer. / **已推迟:** 限住 chunked 恶意 body 属外部主动侵害硬化(同 P1-5 类),按用户「功能优先、外部侵害防护后置」推迟。
The guard keys on `content-length` and intentionally falls through when it is absent or chunked ([`routes/server.ts:99-104`](../../managed-agents-api/routes/server.ts#L99)) — a self-admitted hole that lets a chunked hostile body buffer unbounded. *Acceptance criteria:* a request body exceeding the configured limit is rejected even without a declared `content-length`, by bounding bytes actually read; the existing `content-length` fast-path is preserved.

守卫以 `content-length` 为键、缺失或 chunked 时有意放行——一个自陈的洞,让 chunked 恶意 body 无界缓冲。*验收:* 即便无声明的 `content-length`,超过配置上限的 body 也被拒,通过限定实际读取字节;保留既有 `content-length` 快路径。

**P2-10. The in-memory event array per session is unbounded.** / **每 session 的内存事件数组无界。** — ✅ **shipped 2026-07-01** (`d14f740`, `63368cc`): events dropped from RAM, paged from SQLite.
Disk is O(1) append (ADR-020), but `Store` keeps the full per-session array in RAM ([`core/store.ts:30`](../../managed-agents-api/core/store.ts#L30)) and `listEvents` slices it in memory. A long-running session grows RAM without bound. *Acceptance criteria:* per-session in-memory event retention is bounded (window/cap) while history reads serve older events from the durable SQLite store (§7); the SSE live path is unaffected. *(Largely falls out of the Phase-1 SQLite substrate — the `Store` queries with `LIMIT` rather than holding a full array; this item tracks confirming the bound + SSE-path safety.)*

磁盘 O(1) append(ADR-020),但 `Store` 在 RAM 里保留每 session 全量数组、`listEvents` 在内存切片。长跑 session 内存无界增长。*验收:* 每 session 内存事件保留有界(窗口/上限),历史读从持久 SQLite 存储(§7)服务旧事件;SSE 实时路径不受影响。*(大体随 Phase-1 SQLite 底座自然消解——`Store` 用 `LIMIT` 查询、不再常驻全量数组;本项跟踪确认该有界 + SSE 路径安全。)*

**P2-11. The `tool_use` / `tool_result` / `thinking` translation rows are still unverified.** / **`tool_use` / `tool_result` / `thinking` 映射行至今未验证。** — ◐ **shape-verified 2026-07-01:** real Anthropic-Messages content blocks captured via the local proxy (`copilot-api` inspector) confirm `translate.ts` maps the `tool_use{id:"toolu_…",name,input}` / `thinking{thinking}` (+`signature` ignored) / `tool_result` (string|array `content` normalized, `is_error` coerced) **shapes** correctly (pinned in `translate.test.ts`). **Residual:** the proxy is the Messages-API wire, but `translate` consumes the claude CLI stream-json subprocess wire — the CLI wraps a verbatim Anthropic message (envelope confirmed only for a text block), so the tool/thinking envelope is a strong **inference**; a tool-exercising CLI-stdout capture would fully close it (design §9). / ◐ **形状已验证:** 经本地代理捕获的真 Anthropic-Messages 内容块证实 `translate.ts` 三行形状映射正确(`translate.test.ts` 钉死)。**残留:** 代理是 Messages-API 线,translate 消费的是 claude CLI stream-json 线——CLI 包裹逐字 Anthropic message(仅文本块的信封已证),故 tool/thinking 信封是强推断;一次工具型 CLI stdout 捕获可彻底闭合(design §9)。
The design doc's §9 risk 3 ([`docs/2026-06-24-ma-local-backend-design.md`](../../managed-agents-api/docs/2026-06-24-ma-local-backend-design.md)) and the plan's Task 5 ([`docs/2026-06-24-ma-local-backend-plan.md`](../../managed-agents-api/docs/2026-06-24-ma-local-backend-plan.md)) flag these mapping rows as best-effort/unverified (no tool-exercising capture exists); the code itself carries `unverified` comments at [`cloud-driver/translate.ts:11-15,23-25`](../../managed-agents-api/cloud-driver/translate.ts#L11). Only the text path is pinned against a real capture. *Acceptance criteria:* a real tool-exercising `claude` stream-json capture is obtained and the `tool_use`/`tool_result`/`thinking` rows in [`cloud-driver/translate.ts`](../../managed-agents-api/cloud-driver/translate.ts) are pinned against it (committed fixture), or the rows are explicitly re-scoped if reality diverges. *(This is correctness, not hardening — included because a backend that emits wrong tool events under load is not production-trustworthy.)*

设计 §9 风险 3 与 plan 的 Task 5 标注这些映射行为 best-effort/未验证(无工具型捕获);代码自身在 `translate.ts:11-15,23-25` 带 `unverified` 注释。只有文本路径钉了真捕获。*验收:* 取得真工具型 `claude` stream-json 捕获,把 `translate.ts` 的 `tool_use`/`tool_result`/`thinking` 行钉против它(提交 fixture),或在现实分歧时显式重定范围。*(这是正确性、非硬化——纳入因为一个在负载下发错工具事件的后端不可信赖生产。)*

---

## 4. Phasing / 分阶段

The three P0 items are one coherent durability slice and should land together (persistence is only safe once ids are collision-free and reload is reconciled — turning on the SQLite store without P0-2/P0-3 would persist colliding ids and resurrect zombies). P1 and P2 are independently shippable after.

三个 P0 是一个连贯的durability切片、应一起落地(只有 id 无碰撞且重载已对账,持久化才安全——只开 SQLite 存储而不做 P0-2/P0-3 会持久化碰撞 id 并复活僵尸)。P1、P2 之后可独立交付。

| Phase | Items | Deliverable boundary |
|---|---|---|
| **Phase 1 — durable & restart-correct (on SQLite)** ✅ **shipped 2026-07-01** | P0-1, P0-2, P0-3 | Real entrypoints persist on embedded SQLite (supersedes ADR-020's jsonl, §7), on by default + ephemeral mode; restart preserves resources + event history with **ULID** ids (no collision); reloaded live sessions are honestly terminal. One green slice, **ADR-023** (SQLite substrate + ULID + persistence-on-by-default + boot reconciliation). |
| **Phase 2 — service hardening** ✅ **shipped 2026-07-01** | P1-4, P1-7, P1-8, P1-6 | Idle reclaim; dependency-aware readiness; deterministic SSE closure on archive; a documented run-as-service target wiring all of the above. *(P1-5 child env allowlist deferred by user decision — external-attack hardening, not functionality.)* |
| **Phase 3 — polish** ◐ **partial 2026-07-01** | P2-8, P2-9, P2-10, P2-11 | **P2-10 shipped** (events paged from SQLite, in-RAM arrays dropped). **P2-11 shape-verified** (real Anthropic-Messages content blocks captured via the local proxy confirm the tool_use/tool_result/thinking shapes + `translate.ts` mapping, pinned in `translate.test.ts`; residual: the CLI-stream-json envelope for tools is inferred, not captured — see the item). **P2-8 deferred** (tightening input validation risks Role-4 SDK compat — lenient coercion is currently *more* compatible; revisit on a concrete malformed-input problem). **P2-9 deferred** (chunked-body bound is external-attack hardening — same class as P1-5, per user). |

---

## 5. Verification / 验证

- **Restart durability test** (Phase 1): the durability *contract* — restart preserves resources + event history — is already specified by the existing file-store tests ([`test/store.persist.test.ts`](../../managed-agents-api/test/store.persist.test.ts) "persists … across an API restart"; [`test/store.events.test.ts`](../../managed-agents-api/test/store.events.test.ts) replays the event log). Phase 1 **re-realizes that contract on SQLite**: those tests are ported to the SQLite store (same observable behavior, reimplemented) and extended with what they never covered — the **real entrypoints** actually persisting (P0-1), **no id collision** across restart via ULID (P0-2), and ex-`running` sessions reloading **honest-terminal** rather than as un-driveable 404s (P0-3).
- **No-regression on the SDK oracle:** the existing `@anthropic-ai/sdk` full-turn E2E ([`test/sdk.e2e.test.ts`](../../managed-agents-api/test/sdk.e2e.test.ts)) and the byte-exact / scenario gates must stay green through every phase — hardening must not move a wire shape.
- **Each phase ships its own tests** (TDD): a failing test first for each acceptance criterion, per repo testing discipline.
- **Adversarial review at each boundary** (spec-plan-exec): independent subagent review of plan and of result, closed-loop back to the same reviewer; final whole-repo close-out sweep for cross-file/doc drift.

- **重启durability测试**(阶段1):durability *契约*——重启保住资源 + 事件历史——已由既有文件存储测试规定(`test/store.persist.test.ts`「persists … across an API restart」;`test/store.events.test.ts` 重放事件日志)。Phase 1 **在 SQLite 上重新实现该契约**:这些测试移植到 SQLite 存储(可观测行为不变、实现重写),并补上它们从未覆盖的:**真入口**真的持久化(P0-1)、经 ULID **跨重启无 id 碰撞**(P0-2)、前 `running` session 重载为**诚实终态**而非不可驱动的 404(P0-3)。
- **SDK oracle 不回归:** 既有 `@anthropic-ai/sdk` 全回合 E2E 与字节级/场景 gate 须每阶段全程保绿——硬化不得挪动任何 wire 形状。
- **每阶段自带测试**(TDD):每条验收标准先写失败测试,遵仓库测试纪律。
- **每边界对抗复审**(spec-plan-exec):独立 subagent 审 plan 与结果、闭环回同一复审者;末了全仓收尾扫跨件/文档漂移。

---

## 6. Decisions & remaining open questions / 决策与剩余待决

**Resolved (2026-06-30, user):** / **已决(2026-06-30,用户):**

- **id scheme → ULID** — global uniqueness without seed bookkeeping; injectable clock/entropy keeps tests deterministic; wire-free + sortable for future cursor pagination. *Resolves P0-2.* / **id 方案 → ULID**——无 seed 簿记即全局唯一;时钟/熵可注入、测试仍确定;不影响 wire + 有序利于未来 cursor 分页。*解决 P0-2。*
- **persistence default → on by default + explicit ephemeral mode** — tests/CI run in-memory. *Resolves P0-1's default.* / **持久化默认 → 默认开 + 显式 ephemeral 模式**——测试/CI 走内存。*解决 P0-1 的默认。*
- **idle reclaim → on by default; any activity (inbound event or agent output) resets the window**; timeout value operator-tunable. *Resolves P1-4's default behavior.* / **idle 回收 → 默认开;任何活动(inbound 事件或 agent 输出)重置窗口**;超时值运维可调。*解决 P1-4 默认行为。*
- **storage engine & timing → embedded SQLite, now in Phase 1** (see §7). / **存储引擎与时机 → 嵌入式 SQLite、Phase 1 即采用**(见 §7)。
- **legacy migration → none needed** — no prod file-store data was ever persisted (P0-1), so the SQLite store needs no production legacy reader (see §7). / **历史迁移 → 无需**——生产从未持久化过文件存储数据(P0-1),故 SQLite 存储无需生产 legacy 读取器(见 §7)。

**Still open (resolve at plan time):** / **仍待决(plan 阶段决):**

- **child env allowlist contents** — the minimal allowlist `claude` needs (PATH, HOME, ANTHROPIC_* ?), pinned against a real run. (Affects P1-5.) / **child env 白名单内容**——`claude` 所需最小白名单(PATH、HOME、ANTHROPIC_* ?),钉真运行。(影响 P1-5。)
- **SQLite schema specifics** — table layout, event indexing, and the exact WAL/`synchronous` setting, designed at Phase-1 plan time against the acceptance tests. (Affects P0-1.) / **SQLite 表结构细节**——表布局、事件索引、确切的 WAL/`synchronous` 设定,Phase-1 plan 阶段对着验收测试设计。(影响 P0-1。)
- **compose `/readyz` does not surface MA readiness** — the composed facade's `/readyz` probes MA `/healthz` (liveness), not the new `/readyz`, so P1-7's readiness signal is invisible through compose. Latent only: compose has no production serve-bin. Follow-up: probe MA `/readyz` in `compose/server.mjs`. (Relates to P1-7.) / **compose `/readyz` 未透出 MA readiness**——合成 facade 的 `/readyz` 探的是 MA `/healthz`(liveness)、非新的 `/readyz`,故 P1-7 的 readiness 信号在 compose 下不可见。仅潜在:compose 无生产 serve-bin。后续:在 `compose/server.mjs` 探 MA `/readyz`。(关联 P1-7。)

---

## 7. Storage engine direction / 存储引擎方向 (recorded decision)

**Decision (user, 2026-06-30):** the MA persistence engine is **embedded SQLite (`bun:sqlite`)**, adopted **now in Phase 1** — not Redis, not a networked datastore. It supersedes ADR-020's jsonl+catalog *mechanism* (ADR-013's synchronous-durability *bar* is preserved) and is recorded as **ADR-023** at plan time, which gets its own adversarial review.

**决策(用户,2026-06-30):** MA 持久化引擎是**嵌入式 SQLite(`bun:sqlite`)**,**Phase 1 即采用**——非 Redis、非联网数据存储。它取代 ADR-020 的 jsonl+catalog *机制*(保留 ADR-013 同步 durability *门槛*),plan 阶段记为 **ADR-023**、配自己的对抗复审。

- **SQLite is the Phase-1 substrate (chosen over file-now-then-migrate).** Rather than wire `dataDir` into the jsonl store and migrate later, Phase 1 builds the persisted `Store` directly on `bun:sqlite`, so the durability slice (P0-1/2/3) is implemented **once** on the final substrate. WAL + `synchronous=FULL`/`NORMAL` holds ADR-013's synchronous-durability bar; `bun:sqlite`'s synchronous writes are apples-to-apples with today's `appendFileSync` (no event-loop regression). On the single-node posture it buys: transactions (atomic multi-row catalog updates), foreign-key referential integrity (replacing the hand-checked session→agent/env check at [`routes/server.ts:176`](../../managed-agents-api/routes/server.ts#L176)), indexed event-history reads, and one file instead of `ma-catalog.json` + N `events/<sid>.jsonl`. / **SQLite 是 Phase-1 底座(取「先文件再迁」而代之)。** 不再先把 `dataDir` 接进 jsonl 存储、以后再迁,而是 Phase 1 直接把持久化 `Store` 建在 `bun:sqlite` 上,使 durability 切片(P0-1/2/3)在最终底座上**只实现一次**。WAL + `synchronous=FULL`/`NORMAL` 守住 ADR-013 同步 durability 门槛;`bun:sqlite` 同步写与今天的 `appendFileSync` apples-to-apples(无事件循环回归)。单机姿态下白送:事务(catalog 多行原子更新)、外键引用完整性(替 `routes/server.ts:176` 手查的 session→agent/env)、索引化事件历史读、单文件取代 `ma-catalog.json` + N 个 `events/<sid>.jsonl`。

- **No legacy migration burden.** Because MA persistence was never wired into a real entrypoint (P0-1), there is **no production file-store data in the wild to migrate** — SQLite-now needs no legacy-file reader for prod (only dev/test fixtures, which are simply recreated). This is a direct reason SQLite-now is cheap here. / **无历史迁移负担。** 因为 MA 持久化从没接进真入口(P0-1),**外面没有任何生产文件存储数据要迁**——SQLite-now 不需要读旧文件的生产兼容器(只有 dev/test fixture,直接重建即可)。这正是 SQLite-now 在此处代价小的直接原因。

- **Several P2 items partly fall out of the substrate.** With events in SQLite, P2-10 (bounded in-RAM events) is mostly free — the `Store` queries events with `LIMIT` instead of holding a full in-RAM array; status-filtered + cursor listing (future) becomes a SQL query, not hand-rolled slicing. These stay tracked as P2 (the endpoints/wiring are still work), but the substrate removes their hard part. / **几个 P2 项随底座部分自然消解。** 事件落 SQLite 后,P2-10(内存事件有界)基本白得——`Store` 用 `LIMIT` 查事件、而非常驻全量数组;按 status 过滤 + cursor 列举(未来)变成 SQL 查询、非手搓切片。它们仍作为 P2 跟踪(端点/接线仍是活),但底座消掉了其难点。

- **Redis is excluded.** It targets the multi-process/distributed-sharing case the North Star rules out; for single-node durability it is either a regression (RDB snapshot loss window) or a wash (AOF always-fsync ≈ the existing jsonl) plus a daemon dependency that contradicts ADR-017's zero-heavyweight-deps posture. The whole stack (incl. rc-bridge's `engine-state.json`) is file-based today; SQLite stays embedded and dependency-light, Redis would not. / **Redis 排除。** 它瞄准北极星排除的多进程/分布式共享场景;单机 durability 下它要么倒退(RDB 快照丢失窗口)要么打平(AOF always-fsync ≈ 既有 jsonl)、还多一个 daemon 依赖、违背 ADR-017 零重依赖姿态。整栈(含 rc-bridge 的 `engine-state.json`)今天都是文件式;SQLite 仍嵌入式、依赖轻,Redis 不是。
