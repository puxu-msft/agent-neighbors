# Spec — `managed-agents-api` production-readiness residue (single-node, Role-4-preserving)
# 规格 —— `managed-agents-api` 生产就绪残差（单节点、保留 Role-4）

**Status:** Draft for review · **Extends:** [`docs/decisions/2026-06-29-production-hardening.md`](../decisions/2026-06-29-production-hardening.md) (ADR-017…020) and its North Star · **Durability bar:** [`2026-06-27-restructure-and-maturation.md`](2026-06-27-restructure-and-maturation.md) ADR-013 (unchanged) · **Convention:** bilingual, English paragraph first then Chinese; code/trees/tables stay technical.

> This spec does **not** reopen ADR-017…020. It measures `managed-agents-api` against the posture those ADRs already declared — *a correct local single-machine backend, hardened to run reliably as a real service, not multi-tenant / not horizontally scaled* — and specifies only the **residue**: the items that cross that already-declared bar yet are not met. New decisions surfaced here would be recorded as ADR-021+ at plan time.
>
> 本规格**不**重开 ADR-017…020。它以那几条 ADR 已声明的定位——*正确的本地单机后端、硬化到能作为真服务可靠运行、非多租户、非水平扩展*——为基线，衡量 `managed-agents-api`，只规定**残差**:越过那条已声明门槛、却仍未达成的项。这里浮现的新决策将在 plan 阶段记为 ADR-021+。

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

ADR-017 (structured JSONL logger + `x-request-id` correlation + `/healthz`·`/readyz` + counters), ADR-018 (default `127.0.0.1` bind + body/event-batch/session/SSE limits + crash guards), ADR-019 (`installLifecycle` graceful shutdown), ADR-020 (MA events as per-session append-only `events/<sid>.jsonl`, O(1) synchronously durable; catalog atomic temp+rename + corrupt-recovery). The residue below sits **on top of** these — it does not replace any of them.

ADR-017(结构化 JSONL 日志 + `x-request-id` 关联 + `/healthz`·`/readyz` + 计数器)、ADR-018(默认绑 `127.0.0.1` + body/event-batch/会话/SSE 上限 + crash guard)、ADR-019(`installLifecycle` 优雅关停)、ADR-020(MA 事件改 per-session append-only `events/<sid>.jsonl`、O(1) 同步durable;catalog 原子 temp+rename + 损坏恢复)。下列残差**叠加**在这些之上,不替代其中任何一条。

---

## 3. Residue / 残差

Each item: **the gap (verified at file:line)** → **why it crosses the declared bar** → **acceptance criteria** (testable, intent-level; the *how* is for the plan).

每项:**缺口(已在 file:line 核实)** → **为何越过已声明门槛** → **验收标准**(可测、意图级;*怎么做*留给 plan)。

### P0 — durability/correctness defects against the "survives restarts" bar / 违反「扛得住重启」门槛的durability·正确性缺陷

**P0-1. MA durability is never wired into a real entrypoint.** / **MA durability 从未接线进真入口。**
The `Store` supports synchronous on-disk durability only when constructed with a `dataDir` ([`managed-agents-api/core/store.ts:40`](../../managed-agents-api/core/store.ts#L40)). But neither real entrypoint passes one: [`managed-agents-api/main.ts:26`](../../managed-agents-api/main.ts#L26) calls `buildServer({ claudeArgv })`, and [`compose/server.mjs:32`](../../compose/server.mjs#L32) calls `buildMa({ claudeArgv, engine })` — both omit `dataDir`. So in production the MA catalog and event log are pure in-memory; the ADR-013/ADR-020 durability mechanism is dead code outside tests. *Why it crosses the bar:* ADR-013 makes "survives restarts (persistence)" a defining property of the stack; an entrypoint that never persists silently fails it. *Acceptance criteria:* (a) `bun run start` and the composed listener persist MA agents/envs/sessions/events to a configured data directory by default; (b) the data directory is operator-configurable (env) with a sane default and is created if absent; (c) an automated test starts a server, creates resources, restarts a fresh server over the same dir, and reads the resources and event history back.

`Store` 仅在构造时给 `dataDir` 才有同步落盘durability,但两个真入口都不传:`main.ts:26` 是 `buildServer({ claudeArgv })`,`compose/server.mjs:32` 是 `buildMa({ claudeArgv, engine })`——都漏掉 `dataDir`。故生产中 MA catalog 与事件日志纯在内存;ADR-013/020 的durability机制在测试外是死代码。*为何越界:* ADR-013 把「扛得住重启(持久化)」立为本栈定义性属性;一个从不持久化的入口静默地违反了它。*验收:*(a)`bun run start` 与合成 listener 默认把 MA agents/envs/sessions/events 持久化到配置的数据目录;(b)数据目录可由运维配置(env)、有合理默认、缺失即创建;(c)自动化测试:起 server → 建资源 → 在同一目录上重启全新 server → 读回资源与事件历史。

**P0-2. Identifiers are not unique across restarts/instances.** / **标识符跨重启/实例不唯一。**
`makeIdGen` mints `<prefix>_<salt><base36-zero-padded-counter>` from a counter that resets to 0 on every construction ([`managed-agents-api/core/ids.ts:5-8`](../../managed-agents-api/core/ids.ts#L5)); `main.ts` passes no `salt`, so it defaults to `"loc"` ([`routes/server.ts:46`](../../managed-agents-api/routes/server.ts#L46)). After a restart the counter restarts at 0 and re-mints `agent_loc00000001`, `session_loc00000001`, … — colliding with ids already persisted (once P0-1 lands) and guaranteeing collisions across any two instances sharing a dir. *Why it crosses the bar:* durability is meaningless if a restart overwrites prior resources by id collision. *Acceptance criteria:* (a) ids minted after a restart never collide with ids minted before it, for the same data directory; (b) determinism for tests is preserved via an explicitly injectable seed (tests opt in; production does not rely on the fixed default); (c) a test asserts no id collision across a restart boundary.

`makeIdGen` 是 `salt + 从0自增计数器`;`main.ts` 不传 `salt`、默认 `"loc"`。重启后计数器从 0 重启、重新生成 `agent_loc00000001`…——与已持久化 id(P0-1 落地后)碰撞,且任何两个共享目录的实例必撞。*为何越界:* 若重启会因 id 碰撞覆盖既有资源,durability 即无意义。*验收:*(a)同一数据目录下,重启后生成的 id 绝不与重启前的碰撞;(b)测试的确定性通过显式可注入 seed 保留(测试 opt-in;生产不依赖固定默认);(c)测试断言跨重启边界无 id 碰撞。

**P0-3. No boot reconciliation: a reloaded live session is un-driveable.** / **无 boot 对账:重载的活动 session 不可驱动。**
`Store.load()` rebuilds the maps verbatim with no status reconciliation (verified: no `terminated`/`reconcile`/`orphan` logic in [`core/store.ts`](../../managed-agents-api/core/store.ts)), and `buildServer` does not reconcile either. A session persisted as `running`/`idle` reloads with that status but **no `live` entry and no `claude` child** (the child died with the old process). `POST …/events` then falls to `if (!l) return 404` ([`routes/server.ts:316`](../../managed-agents-api/routes/server.ts#L316)) — a session the catalog says exists and is "running" that cannot be driven and is not honestly terminated. *Why it crosses the bar:* this is the boot-side complement of ADR-019's shutdown contract; without it, persistence resurrects zombies. *Acceptance criteria:* (a) on load, any cloud-backed session whose runtime is gone is transitioned to a terminal, honest status and a `session.status_terminated` event is recorded so a reconnecting client observes closure; (b) bridge-backed sessions follow the lease-reclaim contract (ADR-013/019), not this path; (c) a test persists a `running` session, restarts, and asserts the reloaded session reports terminal status and that driving it returns a documented terminal response (not a bare 404 "not found").

`Store.load()` 原样重建 maps、无状态对账(已核:`core/store.ts` 无 `terminated`/`reconcile`/`orphan` 逻辑),`buildServer` 也不对账。持久化为 `running`/`idle` 的 session 以该状态重载,但**无 `live` 条目、无 `claude` child**(child 随旧进程死)。`POST …/events` 落到 `if(!l) return 404`——catalog 说存在且「running」、却驱动不了也未诚实 terminated。*为何越界:* 这是 ADR-019 关停契约的 boot 侧补集;缺它,持久化会复活僵尸。*验收:*(a)load 时,任何运行态已消失的 cloud session 转入终态、诚实状态,并记一条 `session.status_terminated` 事件,使重连客户端观察到闭合;(b)bridge session 走租约回收契约(ADR-013/019)、不走此路;(c)测试:持久化一个 `running` session → 重启 → 断言重载 session 报终态、且驱动它返回文档化的终态响应(而非裸 404「不存在」)。

### P1 — service-hardening, in-scope, not ADR-decided / 服务硬化、域内、ADR 未裁定

**P1-4. Idle cloud sessions leak `claude` children.** / **空闲 cloud session 泄漏 `claude` child。**
A cloud `Session` holds its `Bun.spawn`ed child until `archive` or crash ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)); there is no idle timeout. An abandoned session (client disconnects, never archives) keeps a child and a `live` entry indefinitely, counting against `MA_MAX_SESSIONS`. *Acceptance criteria:* (a) a cloud session idle (no inbound event, no agent output) beyond an operator-configurable timeout is terminated like an archive (child stopped, `live` released, `session.status_terminated` emitted, status persisted); (b) the timeout is disable-able; (c) a test drives an idle session past a short configured timeout and asserts termination + child stop + session-cap release.

cloud `Session` 持其 `Bun.spawn` child 至 `archive` 或 crash;无 idle 超时。被弃 session(客户端断连、从不 archive)无限期占着 child 与 `live` 条目、计入 `MA_MAX_SESSIONS`。*验收:*(a)cloud session 空闲(无 inbound 事件、无 agent 输出)超过运维可配超时即按 archive 终止(停 child、释放 `live`、发 `session.status_terminated`、持久化状态);(b)超时可关闭;(c)测试:驱动一个空闲 session 越过短配置超时,断言终止 + 停 child + 释放会话额度。

**P1-5. The tool-executing child inherits the full parent environment.** / **执行工具的子进程继承全量父环境。**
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

**P2-8. Boundary input is parsed as `any` with no schema.** / **边界输入按 `any` 解析、无 schema。**
`readJson` returns `any` ([`routes/server.ts:62`](../../managed-agents-api/routes/server.ts#L62)); request/event field access is unchecked. *Acceptance criteria:* request bodies and inbound events are validated against an explicit schema at the boundary, rejecting malformed shapes with a precise `invalid_request_error` instead of silently coercing (e.g. a malformed `user.message` content shape today yields empty text rather than an error). The validation must keep the Role-4 tolerance the SDK relies on (accept both the bare-string and object forms already handled for `model`/`agent`/`content`).

`readJson` 返回 `any`;请求/事件字段访问无校验。*验收:* 请求体与 inbound 事件在边界按显式 schema 校验,畸形形状以精确 `invalid_request_error` 拒绝、而非静默强转(如今天畸形的 `user.message` content 产空文本而非报错)。校验须保留 SDK 依赖的 Role-4 容忍(接受已对 `model`/`agent`/`content` 处理的裸串与对象两种形态)。

**P2-9. The body-size guard is bypassed without `content-length`.** / **无 `content-length` 时 body 守卫被绕过。**
The guard keys on `content-length` and intentionally falls through when it is absent or chunked ([`routes/server.ts:99-104`](../../managed-agents-api/routes/server.ts#L99)) — a self-admitted hole that lets a chunked hostile body buffer unbounded. *Acceptance criteria:* a request body exceeding the configured limit is rejected even without a declared `content-length`, by bounding bytes actually read; the existing `content-length` fast-path is preserved.

守卫以 `content-length` 为键、缺失或 chunked 时有意放行——一个自陈的洞,让 chunked 恶意 body 无界缓冲。*验收:* 即便无声明的 `content-length`,超过配置上限的 body 也被拒,通过限定实际读取字节;保留既有 `content-length` 快路径。

**P2-10. The in-memory event array per session is unbounded.** / **每 session 的内存事件数组无界。**
Disk is O(1) append (ADR-020), but `Store` keeps the full per-session array in RAM ([`core/store.ts:30`](../../managed-agents-api/core/store.ts#L30)) and `listEvents` slices it in memory. A long-running session grows RAM without bound. *Acceptance criteria:* per-session in-memory event retention is bounded (window/cap) while history reads still serve older events from the durable `events/<sid>.jsonl`; the SSE live path is unaffected. *(Note: bounded by the single-machine North Star — this is "don't leak RAM over a long session," not "scale to huge histories.")*

磁盘 O(1) append(ADR-020),但 `Store` 在 RAM 里保留每 session 全量数组、`listEvents` 在内存切片。长跑 session 内存无界增长。*验收:* 每 session 内存事件保留有界(窗口/上限),而历史读仍从持久 `events/<sid>.jsonl` 服务旧事件;SSE 实时路径不受影响。*(注:受单机北极星约束——这是「长 session 别漏 RAM」,不是「扩到巨量历史」。)*

**P2-11. The `tool_use` / `tool_result` / `thinking` translation rows are still unverified.** / **`tool_use` / `tool_result` / `thinking` 映射行至今未验证。**
The design doc's §9 risk 3 ([`docs/2026-06-24-ma-local-backend-design.md`](../../managed-agents-api/docs/2026-06-24-ma-local-backend-design.md)) and the plan's Task 5 ([`docs/2026-06-24-ma-local-backend-plan.md`](../../managed-agents-api/docs/2026-06-24-ma-local-backend-plan.md)) flag these mapping rows as best-effort/unverified (no tool-exercising capture exists); the code itself carries `unverified` comments at [`cloud-driver/translate.ts:11-15,23-25`](../../managed-agents-api/cloud-driver/translate.ts#L11). Only the text path is pinned against a real capture. *Acceptance criteria:* a real tool-exercising `claude` stream-json capture is obtained and the `tool_use`/`tool_result`/`thinking` rows in [`cloud-driver/translate.ts`](../../managed-agents-api/cloud-driver/translate.ts) are pinned against it (committed fixture), or the rows are explicitly re-scoped if reality diverges. *(This is correctness, not hardening — included because a backend that emits wrong tool events under load is not production-trustworthy.)*

设计 §9 风险 3 与 plan 的 Task 5 标注这些映射行为 best-effort/未验证(无工具型捕获);代码自身在 `translate.ts:11-15,23-25` 带 `unverified` 注释。只有文本路径钉了真捕获。*验收:* 取得真工具型 `claude` stream-json 捕获,把 `translate.ts` 的 `tool_use`/`tool_result`/`thinking` 行钉против它(提交 fixture),或在现实分歧时显式重定范围。*(这是正确性、非硬化——纳入因为一个在负载下发错工具事件的后端不可信赖生产。)*

---

## 4. Phasing / 分阶段

The three P0 items are one coherent durability slice and should land together (persistence is only safe once ids are collision-free and reload is reconciled — wiring `dataDir` without P0-2/P0-3 would persist colliding ids and resurrect zombies). P1 and P2 are independently shippable after.

三个 P0 是一个连贯的durability切片、应一起落地(只有 id 无碰撞且重载已对账,持久化才安全——只接 `dataDir` 而不做 P0-2/P0-3 会持久化碰撞 id 并复活僵尸)。P1、P2 之后可独立交付。

| Phase | Items | Deliverable boundary |
|---|---|---|
| **Phase 1 — durable & restart-correct** | P0-1, P0-2, P0-3 | Real entrypoints persist; restart preserves resources + event history with no id collision; reloaded live sessions are honestly terminal. One green slice, one ADR (021) for the reconciliation + id-seed decisions. |
| **Phase 2 — service hardening** | P1-4, P1-5, P1-7, P1-8, P1-6 | Idle reclaim; child env allowlist; dependency-aware readiness; deterministic SSE closure on archive; a documented run-as-service target wiring all of the above. |
| **Phase 3 — polish** | P2-8, P2-9, P2-10, P2-11 | Boundary schema validation; chunked-body bound; bounded in-RAM events; verified tool/thinking translation. |

---

## 5. Verification / 验证

- **Restart durability test** (Phase 1): note that catalog/event durability *through the API* is **already** proven when `dataDir` is supplied ([`test/store.persist.test.ts`](../../managed-agents-api/test/store.persist.test.ts) "persists … across an API restart"; [`test/store.events.test.ts`](../../managed-agents-api/test/store.events.test.ts) replays the event log). What Phase 1 adds is specifically: (a) the **real entrypoints** actually pass `dataDir` (P0-1), (b) **no id collision** across the restart boundary (P0-2), and (c) ex-`running` sessions reload as **honest-terminal**, not un-driveable 404s (P0-3) — none of which the existing tests cover.
- **No-regression on the SDK oracle:** the existing `@anthropic-ai/sdk` full-turn E2E ([`test/sdk.e2e.test.ts`](../../managed-agents-api/test/sdk.e2e.test.ts)) and the byte-exact / scenario gates must stay green through every phase — hardening must not move a wire shape.
- **Each phase ships its own tests** (TDD): a failing test first for each acceptance criterion, per repo testing discipline.
- **Adversarial review at each boundary** (spec-plan-exec): independent subagent review of plan and of result, closed-loop back to the same reviewer; final whole-repo close-out sweep for cross-file/doc drift.

- **重启durability测试**(阶段1):catalog/事件经 API 的durability在给了 `dataDir` 时**已**被证(`test/store.persist.test.ts`「persists … across an API restart」;`test/store.events.test.ts` 重放事件日志)。阶段1 新增的专指:(a)**真入口**真的传 `dataDir`(P0-1);(b)跨重启边界**无 id 碰撞**(P0-2);(c)前 `running` session 重载为**诚实终态**、而非不可驱动的 404(P0-3)——这三点既有测试都未覆盖。
- **SDK oracle 不回归:** 既有 `@anthropic-ai/sdk` 全回合 E2E 与字节级/场景 gate 须每阶段全程保绿——硬化不得挪动任何 wire 形状。
- **每阶段自带测试**(TDD):每条验收标准先写失败测试,遵仓库测试纪律。
- **每边界对抗复审**(spec-plan-exec):独立 subagent 审 plan 与结果、闭环回同一复审者;末了全仓收尾扫跨件/文档漂移。

---

## 6. Open questions (resolve at plan time) / 待决问题(plan 阶段决)

1. **id scheme** — keep `salt+counter` with a persisted/random per-process seed, or switch to ULID/UUID? ULID gives uniqueness for free but loosens the deterministic-test story; a persisted seed keeps determinism opt-in. (Affects P0-2.) / id 方案——保留 `salt+counter` 配持久化/随机 per-process seed,还是改 ULID/UUID?ULID 白送唯一性但松动确定性测试;持久化 seed 保留确定性 opt-in。
2. **persistence default** — is persistence **on by default** with a default dir, or opt-in via env? The durability bar argues on-by-default; a throwaway test/CI run may prefer ephemeral. Propose: on by default, with an explicit ephemeral mode. (Affects P0-1.) / 持久化默认——默认开 + 默认目录,还是 env opt-in?durability门槛主张默认开;一次性测试/CI 可能偏好临时。建议:默认开 + 显式临时模式。
3. **idle-timeout default** — what default idle window for P1-4, and should agent output (not just inbound events) reset it? (Affects P1-4.) / idle 超时默认——P1-4 默认空闲窗多长,agent 输出(非仅 inbound 事件)是否重置它?
4. **child env allowlist contents** — the minimal allowlist `claude` needs (PATH, HOME, ANTHROPIC_* ?), pinned against a real run. (Affects P1-5.) / child env 白名单内容——`claude` 所需最小白名单(PATH、HOME、ANTHROPIC_* ?),钉真运行。

---

## 7. Storage engine direction / 存储引擎方向 (recorded decision)

**Decision (user, 2026-06-30):** the mid/long-term persistence engine is **embedded SQLite (`bun:sqlite`)** — not Redis, not a networked datastore. This graduates to a formal ADR with adversarial review when the migration phase is actually planned; it is recorded here so the phasing reflects it.

**决策(用户,2026-06-30):** 中长期持久化引擎是**嵌入式 SQLite(`bun:sqlite`)**——非 Redis、非联网数据存储。它在迁移 phase 真正规划时升格为正式 ADR(配对抗复审);此处先记录,使分阶段反映它。

- **P0 (Phase 1) does NOT migrate.** It wires `dataDir` into the real entrypoints over the existing ADR-020 jsonl file store, which already meets the synchronous-durability bar. Introducing a DB to fix an entrypoint-wiring bug would reopen ADR-020's settled durability design and violate YAGNI. The file store is the Phase-1 backend. / **P0(阶段1)不迁移。** 只把 `dataDir` 接进真入口、跑在既有 ADR-020 jsonl 文件存储上——它已达同步 durability 门槛。为修一个接线 bug 引 DB 会重开 ADR-020 已定的 durability 设计、违反 YAGNI。文件存储就是阶段1 后端。

- **SQLite is adopted in a later dedicated phase, demand-triggered.** The trigger is when the P2 query needs (P2-10 bounded in-RAM events with paged disk reads; status-filtered + cursor listing) make the file store's hand-rolled querying the bottleneck. What SQLite buys, on the single-node posture: transactions (atomic multi-row catalog updates), foreign-key referential integrity (replacing the hand-checked session→agent/env check at [`routes/server.ts:176`](../../managed-agents-api/routes/server.ts#L176)), indexed event-history reads, bounded in-RAM events with paged disk reads, and one file instead of `ma-catalog.json` + N `events/<sid>.jsonl`. WAL + `synchronous=FULL`/`NORMAL` preserves ADR-013's synchronous-durability bar; `bun:sqlite`'s synchronous writes are apples-to-apples with today's `appendFileSync` (no event-loop regression versus the current sync-durable path). The migration is its own phase with its own ADR (candidate ADR-021/022) and a forward-compat note for reading the legacy file store on first load. / **SQLite 在后续专门 phase 按需触发采用。** 触发点:P2 查询需求(P2-10 内存事件有界 + 磁盘分页读;按 status 过滤 + cursor 列举)使文件存储手搓查询成为瓶颈时。单机姿态下 SQLite 白送:事务、外键引用完整性(替 `routes/server.ts:176` 手查的 session→agent/env)、索引化事件历史读、内存事件有界 + 磁盘分页读、单文件取代 `ma-catalog.json` + N 个 `events/<sid>.jsonl`。WAL + `synchronous=FULL`/`NORMAL` 保住 ADR-013 同步 durability 门槛;`bun:sqlite` 同步写与今天的 `appendFileSync` apples-to-apples(相较现有同步-durable 路径无事件循环回归)。迁移自成一 phase、配自己的 ADR(候选 ADR-021/022)、并附首次 load 读取旧文件存储的前向兼容说明。

- **Redis is excluded.** It targets the multi-process/distributed-sharing case the North Star rules out; for single-node durability it is either a regression (RDB snapshot loss window) or a wash (AOF always-fsync ≈ the existing jsonl) plus a daemon dependency that contradicts ADR-017's zero-heavyweight-deps posture. The whole stack (incl. rc-bridge's `engine-state.json`) is file-based today; SQLite stays embedded and dependency-light, Redis would not. / **Redis 排除。** 它瞄准北极星排除的多进程/分布式共享场景;单机 durability 下它要么倒退(RDB 快照丢失窗口)要么打平(AOF always-fsync ≈ 既有 jsonl)、还多一个 daemon 依赖、违背 ADR-017 零重依赖姿态。整栈(含 rc-bridge 的 `engine-state.json`)今天都是文件式;SQLite 仍嵌入式、依赖轻,Redis 不是。
