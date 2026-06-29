# Decision record — `claude-remote-3rd` production hardening
# 决策记录 —— `claude-remote-3rd` 生产硬化

**Date:** 2026-06-29 · **Status:** Accepted · **Supersedes:** the "preliminary-mature, *not production*" non-goal of [`2026-06-27-restructure-and-maturation.md`](2026-06-27-restructure-and-maturation.md) ADR-013 (the durability bar of ADR-013 itself is **unchanged**). · **Convention:** bilingual, English paragraph first.

This record captures the decisions behind the production-hardening pass (observability → perimeter → persistence performance), done after the 2026-06-27 restructure. The driving constraint, set by the user: **harden for operation while preserving the Role-4 impersonator semantics** — a real `claude` CLI/SDK must still connect, so client authentication stays a no-op (the perimeter is bind + limits, not auth). Each ADR below traces to shipped, reviewed commits.

本记录沉淀生产硬化(可观测 → 周界 → 持久化性能)的决策,在 2026-06-27 重构之后进行。用户设定的根约束:**为运行硬化、同时保留 Role-4 替代器语义**——真 `claude` CLI/SDK 必须仍连得进,故客户端鉴权保持 no-op(周界靠绑定 + 限额,而非鉴权)。下列每条 ADR 都对应已交付、已复审的提交。

---

### ADR-017 — Observability is a structured-log + correlation-id + health-probe layer, not a metrics platform
### ADR-017 —— 可观测性是结构化日志 + correlation-id + 健康探针层,不是指标平台

**Statement.** A shared zero-dependency JSONL logger (`shared/log.mjs`, stderr-only, `LOG_LEVEL`-gated) is the one logging primitive. Each MA request runs inside an `AsyncLocalStorage` carrying a real correlation id (`x-request-id` in/out, echoed in the error envelope — replacing the hardcoded `req_local`); the control plane gets in-process correlation, but it **downgrades to session-scoped correlation across the data plane** because the worker is a real CLI whose request headers we don't control. Liveness/readiness probes (`/healthz`, `/readyz`) and zero-dep counters ship on every server; counters are surfaced inside the `/healthz` payload — a dedicated `/metrics` endpoint and any Prometheus/OTel dependency are intentionally **not** taken.

**主张。** 一个共享零依赖 JSONL logger(`shared/log.mjs`,仅 stderr、`LOG_LEVEL` 分级)是唯一日志原语。每个 MA 请求跑在 `AsyncLocalStorage` 里、携真 correlation id(`x-request-id` 进出、错误信封回显——替换硬编码 `req_local`);控制面内得进程内关联,但**跨数据面降级为 session 级关联**,因为 worker 是真 CLI、其请求头不由我们控制。健康探针(`/healthz`/`/readyz`)与零依赖计数器在每个 server 上交付;`/metrics` 可选且零依赖。不引入 Prometheus/OTel 依赖。

**Why.** The stack is a loopback single-tenant tool; full telemetry infrastructure is over-engineering. Structured logs + a correlation id + probes are the minimum that makes a failure diagnosable, which the audit found missing (MA was silent on 4xx/5xx). **Realized in:** commits `ce0084f`, `7a598e3`.

**为何。** 本栈是 loopback 单租户工具;完整遥测设施是过度设计。结构化日志 + correlation id + 探针是让故障可诊断的最小集,而审计发现这块缺失(MA 在 4xx/5xx 时静默)。**落地于:** 提交 `ce0084f`、`7a598e3`。

### ADR-018 — Perimeter is bind-address + resource limits, NOT authentication (Role-4 preserved)
### ADR-018 —— 周界是绑定地址 + 资源上限,**不是**鉴权(保留 Role-4)

**Statement.** Servers bind `127.0.0.1` by default (`CCR_BIND`/`MA_BIND` opt into wider exposure). This closes the audit's one Critical — ccr-ingress previously bound `0.0.0.0`, exposing the unauthenticated `/__inject` channel to the network. The e2e is unaffected: the approved host resolves to loopback via `/etc/hosts`, so a real worker still connects (proven by `cli-validate`). Request limits (body size, event-batch length, live-session count, SSE-subscriber count) are env-tunable DoS/footgun guards. Client **authentication stays a no-op** — adding real auth would break the impersonator (the real CLI sends credentials we must *accept*, not validate). Per-IP rate limiting is explicitly **not** done (a loopback single-client surface doesn't need it).

**主张。** server 默认绑 `127.0.0.1`(`CCR_BIND`/`MA_BIND` 才放开)。这关掉审计唯一的 Critical——ccr-ingress 原绑 `0.0.0.0`、把无鉴权 `/__inject` 暴露到全网。e2e 不受影响:approved host 经 `/etc/hosts`→loopback,真 worker 仍连入(`cli-validate` 实证)。请求上限(body 大小、event-batch 长度、并发会话数、SSE 订阅数)是 env 可调的 DoS/footgun 守卫。客户端**鉴权保持 no-op**——加真鉴权会破坏替代器(真 CLI 发来的凭据我们须*接受*、非校验)。**不做** per-IP 限流(loopback 单客户端面无需)。

**Why.** The Role-4 charter (ADR roles.md) makes auth-no-op load-bearing, so the perimeter must come from elsewhere: don't be reachable (bind), and don't be exhaustible (limits). **Realized in:** commit `2699480`.

**为何。** Role-4 章程(roles.md)使 auth-no-op 是承重的,故周界须另寻它处:别可达(绑定)、别可耗尽(上限)。**落地于:** 提交 `2699480`。

### ADR-019 — Graceful shutdown stops in-process children only; never the orchestrator-spawned worker
### ADR-019 —— 优雅关停只停进程内子进程;绝不停 orchestrator spawn 的 worker

**Statement.** A shared `installLifecycle({logger, shutdown})` wires SIGTERM/SIGINT → graceful shutdown (drain SSE, stop in-proc cloud `Session`s, close listeners) → exit; `unhandledRejection` is logged but **not fatal**; `uncaughtException` logs, runs cleanups, then exits non-zero; a `SHUTDOWN_GRACE_MS` force-exit timer (unref'd) backstops a hung cleanup. Shutdown **does not** reach across to kill the orchestrator-spawned `claude` worker — that worker self-exits on transport close and its work item is recovered by the lease-reclaim queue (ADR-013). Force-killing it would defeat reclaim and fight the documented WSL-orphan lifecycle.

**主张。** 共享 `installLifecycle({logger, shutdown})` 接 SIGTERM/SIGINT → 优雅关停(drain SSE、停进程内 cloud `Session`、关 listener)→ 退出;`unhandledRejection` 记录但**不致命**;`uncaughtException` 记录、跑清理、非零退出;`SHUTDOWN_GRACE_MS` 强退定时器(unref)兜底卡死的清理。关停**不**去 kill orchestrator spawn 的 `claude` worker——它在传输关闭时自退、其工作项由租约回收队列恢复(ADR-013)。强杀它会破坏回收、并与文档化的 WSL-orphan 生命周期相冲。

**Why.** The reclaim queue already owns worker-death recovery; a second, eager kill path would double-handle and contradict it. The cleanest shutdown is the smallest one that leaves no half-open listener. **Realized in:** commit `2699480`.

**为何。** 回收队列已主管 worker 死亡恢复;第二条急切 kill 路径会双重处置并与之矛盾。最干净的关停是不留半开 listener 的最小关停。**落地于:** 提交 `2699480`。

### ADR-020 — MA events are a per-session append-only log, not part of the catalog (synchronous durability kept)
### ADR-020 —— MA 事件是 per-session append-only 日志、不在 catalog 内(同步durability不变)

**Statement.** The MA event log moves out of the monolithic catalog into `events/<sid>.jsonl`: `appendEvent` does one synchronous `appendFileSync` (O(1), durable on write) instead of re-stringifying + atomically rewriting the whole catalog per event — the audit's one genuine performance hole (O(n²) per session, paid in the interactive turn path). The catalog (agents/envs/sessions) keeps its atomic temp+rename + corrupt-recovery, minus events. Load replays each jsonl, tolerating a torn last line by skipping it (never quarantining the whole session log). **ADR-013's synchronous-durability bar is preserved** — this is explicitly *not* an async/coalesced-write downgrade (an earlier plan to coalesce catalog writes was rejected in review for exactly that reason).

**主张。** MA 事件日志移出单体 catalog 到 `events/<sid>.jsonl`:`appendEvent` 做一次同步 `appendFileSync`(O(1)、写即 durable),而非每事件重 stringify + 原子重写整个 catalog——审计唯一真性能洞(每会话 O(n²)、付在交互回合路径上)。catalog(agents/envs/sessions)保留原子 temp+rename + 损坏恢复,去掉 events。load 重放每个 jsonl、对尾部残行跳过容忍(绝不隔离整会话日志)。**ADR-013 同步durability门槛保持**——这明确*不是*异步/合并写降级(早先合并 catalog 写的方案正因此在复审中被否)。

**Why.** The cost was in the per-event turn path, not just at scale, so it crosses even the preliminary bar — but the fix must not trade durability for speed. Per-session append-only is O(1) *and* synchronously durable, capturing the win at zero durability cost. **Realized in:** commit `020f720`.

**为何。** 代价在每事件回合路径上、非仅规模,故连初步档都越界——但修复不能拿durability换速度。per-session append-only 既 O(1) *又*同步 durable,零durability代价拿下收益。**落地于:** 提交 `020f720`。

---

## Posture change / 定位变更

ADR-013 framed the stack as "preliminary-mature, durable, **not production**." After this pass the target is **production-hardened, Role-4-preserving**: operable behind probes, observable on failure, bounded against footguns, network-closed by default, and clean on shutdown — while still a faithful impersonator (auth no-op, Anthropic-compat wire shapes, byte-exact ccr selfcheck all intact).

**North star.** The goal is a **correct *local* remote backend that a local `claude` connects into** — faithful single-machine integration, hardened enough to run reliably as a real service on that machine. It is explicitly **not** a multi-tenant authenticated service, a distributed/horizontally-scaled backend, or a replacement for Anthropic's real infrastructure; those are out of scope by choice, not by omission. "Production-hardened" here means *operationally solid for the local-remote use case*, not *cloud-scale*. The model/inference channel remains user-owned and out of scope (unchanged, [`roles.md`](../roles.md) § scope boundary).

ADR-013 把本栈定位为「初步成熟、持久、**非生产**」。本轮之后目标是**生产硬化、保留 Role-4**:探针可运维、故障可观测、footgun 有界、默认网络封闭、关停干净——同时仍是忠实替代器(auth no-op、Anthropic-compat wire 形状、ccr 字节级 selfcheck 全保)。

**北极星。** 目标是**一个正确的*本地*远端后端、供本地 `claude` 接入**——忠实的单机集成,硬化到足以在该机器上作为真服务可靠运行。它明确**不是**多租户鉴权服务、分布式/水平扩展后端、或 Anthropic 真基础设施的替代品;这些是**主动**划在域外、非遗漏。这里的「生产硬化」指*对本地-远端用例运维扎实*,而非*云规模*。模型/推理渠道仍用户自管、域外(不变,[`roles.md`](../roles.md) § 职责边界)。

ADR-013 把本栈定位为「初步成熟、持久、**非生产**」。本轮之后目标是**生产硬化、保留 Role-4**:探针可运维、故障可观测、footgun 有界、默认网络封闭、关停干净——同时仍是忠实替代器(auth no-op、Anthropic-compat wire 形状、ccr 字节级 selfcheck 全保)。它仍**不是**:多租户鉴权服务、水平扩展后端、或 Anthropic 真基础设施的替代品。模型/推理渠道仍用户自管、域外(不变,[`roles.md`](../roles.md) § 职责边界)。
