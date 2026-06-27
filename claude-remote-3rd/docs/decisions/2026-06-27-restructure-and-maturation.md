# Decision Record — `claude-remote-3rd` restructure & maturation
# 决策记录 —— `claude-remote-3rd` 重构与成熟化

This is the authoritative log of the **explicit design decisions** behind turning the three reverse-engineering members (`ingress` / `control` / `sessions`) into a preliminary-mature, durable third-party remote stack. It is a first-class, living document: the **stability vs. churn** of each decision is an audit signal and a roadmap input — a decision that keeps getting revised marks an unstable design area that needs attention; a decision that holds across reviews is trusted foundation.

这是把三个逆向成员（`ingress` / `control` / `sessions`）变成一个初步成熟、持久的第三方远端栈背后**显式设计决策**的权威日志。它是一份一等的活文档：每个决策的**稳定 vs 反复**本身是审核信号与路线图输入——一个反复被修订的决策标记出需要关注的不稳定设计区；一个跨多轮复审仍站得住的决策是可信地基。

> Convention / 约定： bilingual, English paragraph first then its Chinese paragraph; tables, IDs, code, and trees stay technical. See [`docs/plans/2026-06-26-promote-into-claude-remote-3rd.md`](../plans/2026-06-26-promote-into-claude-remote-3rd.md) for the house style.

## How to read this / 如何阅读

Each decision is an ADR with a fixed shape: **ID · Status · Decided · Statement · Why · Rejected alternatives · Realized in · Changelog**. Status is one of `Accepted` (decided, unchanged), `Revised` (decided, but changed at least once during design — the changelog records the shift), `Superseded` (replaced by a later ADR), `Open` (deferred, not yet decided).

每个决策是一条形状固定的 ADR:**ID · 状态 · 决定日 · 主张 · 为何 · 被否方案 · 落地于 · 变更日志**。状态取 `Accepted`（已定、未变）、`Revised`（已定、但设计期至少改过一次——变更日志记录其迁移）、`Superseded`（被后续 ADR 取代）、`Open`（推迟、未决）之一。

The **stability dashboard** at the bottom is the audit surface: it tallies revisions per decision so reviewers can see at a glance where the design churned. When a future change touches a decision, append a changelog entry and bump its revision count there — never silently rewrite a decision in place.

底部的**稳定性仪表盘**是审核面：它按决策汇总修订次数，复审者一眼可见设计在哪里反复。未来改动触及某决策时，追加一条变更日志并在仪表盘累加其修订计数——**绝不**就地无声重写一个决策。

---

## Module structure / 模块结构

### ADR-001 — Split by impersonated wire-surface, not by API/engine functional layer
### ADR-001 —— 按冒充的 wire 面切分，而非按 API/engine 功能层切

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** The members are carved by *which Role-4 wire surface each impersonates* (a vertical, product-surface cut), not by a horizontal functional cut (a shared `api` layer over a shared `engine`).

成员按*各自冒充哪个 Role-4 wire 面*纵向（产品面）切分，而非按横向功能切分（共享 `engine` 之上套共享 `api` 层）。

**Why / 为何：** Once the model and the worker are outsourced, an impersonator owns no agent loop — there is **no shared engine to factor out**; the "engine" is Anthropic's, which is the thing being reconstructed. Each surface is an independent reverse-engineering target pinned to its own binary version, its own fidelity oracle, and (historically) its own runtime. The wire-surface boundary aligns with those natural fault lines; a functional cut would force the three to share a version/oracle and destroy per-surface independence.

一旦 model 与 worker 外包，冒充者就不拥有 agent loop——**没有共享 engine 可抽**；那个「engine」是 Anthropic 的、正是被重建的对象。每个面是独立逆向目标，各钉自己的 binary 版本、各配自己的保真 oracle、（历史上）各用自己的 runtime。wire 面边界恰好沿这些天然断层；功能横切会逼三者共用版本/oracle，摧毁逐面独立性。

**Rejected / 被否：** A horizontal `api/` + `engine/` + `transport/` cut. There is no owned engine to centralize, and the cut would couple three independently-versioned RE targets.

横向 `api/` + `engine/` + `transport/` 切。没有自有 engine 可集中，且会把三个独立版本化的逆向目标焊死。

**Realized in / 落地于：** Spec §Target architecture (the three vertical pillars).

**Changelog:** 2026-06-27 created.

---

### ADR-002 — Three vertical pillars; `ccr-ingress` is parallel to `rc-bridge`, not nested
### ADR-002 —— 三根垂直支柱；`ccr-ingress` 与 `rc-bridge` 平行、不嵌套

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Three top-level pillars — `ccr-ingress/` (data plane), `rc-bridge/` (RC server), `managed-agents-api/` (public MA API). `ccr-ingress` sits **beside** `rc-bridge`, not inside it.

三根顶层支柱——`ccr-ingress/`（数据面）、`rc-bridge/`（RC server）、`managed-agents-api/`（公开 MA API）。`ccr-ingress` **平行于** `rc-bridge`，不在其内。

**Why / 为何：** The dependency points `rc-bridge → ccr-ingress` (the bridge consumes the ingress spawn contract; the worker connects into ingress). The foundation must not nest inside the thing built on it. Also **CCR ⊂ RC**: ingress is the independently-usable subset (you can drive a real worker with ingress alone), and it has distinct provenance (`ccr-byoc-2025-07-29`, reverse-engineered from a different build). A top-level position preserves both the standalone story and the RE-target boundary.

依赖方向是 `rc-bridge → ccr-ingress`（bridge 消费 ingress 的 spawn 契约；worker 连进 ingress）。地基不该嵌进盖在它上面的东西里。且 **CCR ⊂ RC**:ingress 是可独立使用的子集（只用 ingress 就能驱动真 worker），并有独立 provenance（`ccr-byoc-2025-07-29`，逆自不同 build）。顶层位置同时守住 standalone 故事与逆向目标边界。

**Rejected / 被否：** Making `ccr-ingress` a submodule of `rc-bridge`. Inverts the dependency direction and hides the standalone CCR value.

把 `ccr-ingress` 做成 `rc-bridge` 的子模块。倒置依赖方向、埋掉 standalone 的 CCR 价值。

**Realized in / 落地于：** Spec §Target architecture; §Migration map.

**Changelog:** 2026-06-27 created （user confirmed "ccr-ingress 与 rc-bridge 平行"）.

---

### ADR-003 — `rc-bridge` internal layers: `engine` / `api` / `broker`
### ADR-003 —— `rc-bridge` 内部分层：`engine` / `api` / `broker`

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Inside `rc-bridge/`: `engine/` (work-queue + worker lifecycle, version-agnostic, canonical 2026-04 model), `api/` (the RC-native HTTP adapter, `environments-2025-11-01`), `broker/` (the poll→spawn glue). Running `rc-bridge/` whole = a complete standalone RC server.

`rc-bridge/` 内：`engine/`（work-queue + worker lifecycle，版本无关，规范 2026-04 模型）、`api/`（RC-native HTTP adapter,`environments-2025-11-01`）、`broker/`（poll→spawn 胶水）。整体跑 `rc-bridge/` = 一个完整的 standalone RC server。

**Why / 为何：** This is the horizontal layering within the vertical pillar — core (`engine`) ↔ contract edge (`api`) ↔ process glue (`broker`). Keeping execution/contract concerns out of the core is what lets the same engine be reused by `managed-agents-api`.

这是垂直支柱内的横向分层——核心（`engine`）↔ 契约边（`api`）↔ 进程胶水（`broker`）。把执行/契约关注点挡在核心之外，正是同一 engine 能被 `managed-agents-api` 复用的前提。

**Realized in / 落地于：** Spec §Target architecture; Stage plans (rc-bridge stages).

**Changelog:** 2026-06-27 created.

---

### ADR-004 — `managed-agents-api` internal layers: `routes` / `api-compat` / `cloud-driver` / `bridge-driver`
### ADR-004 —— `managed-agents-api` 内部分层：`routes` / `api-compat` / `cloud-driver` / `bridge-driver`

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Inside `managed-agents-api/`: `routes/` (version-agnostic 2026-04 handlers), `api-compat/` (the version-negotiation seam, see ADR-009), `cloud-driver/` (in-process claude executor), `bridge-driver/` (delegates execution to `rc-bridge`). `POST /v1/sessions` is dispatched to a driver **by environment type** (cloud → cloud-driver; bridge → bridge-driver).

`managed-agents-api/` 内：`routes/`（版本无关的 2026-04 处理器）、`api-compat/`（版本协商缝，见 ADR-009）、`cloud-driver/`（进程内 claude 执行器）、`bridge-driver/`（把执行委派给 `rc-bridge`）。`POST /v1/sessions` **按 environment 类型**分流到 driver（cloud → cloud-driver;bridge → bridge-driver）。

**Why / 为何：** The public API is one contract with two interchangeable execution backends; the env type is the fork (this is exactly how the real backend unifies cloud-run-loop and self-hosted-worker). Isolating each execution backend behind a `driver` keeps the route handlers free of execution detail.

公开 API 是一个契约配两个可换执行后端；env 类型是分叉点（真后端正是这样统一「云跑 loop」与「自托管 worker」）。把每个执行后端隔在 `driver` 之后，让路由处理器不沾执行细节。

**Realized in / 落地于：** Spec §Target architecture; Stage plans (managed-agents-api stages).

**Changelog:** 2026-06-27 created.

---

### ADR-005 — `broker` is a distinct unit (queue client), not merged into the engine
### ADR-005 —— `broker` 是独立单元（队列客户端），不并入 engine

**Status:** Accepted · **Decided:** 2026-06-27 · **Location:** `rc-bridge/broker/`

**Statement / 主张：** The poll→spawn glue lives in its own `rc-bridge/broker/` unit with its own entry point. The worker-facing **poll seam is preserved** (the broker long-polls the queue, faithful to the real bridge worker), not collapsed into an enqueue-then-spawn shortcut.

poll→spawn 胶水住在自己的 `rc-bridge/broker/` 单元、有独立入口。面向 worker 的 **poll 接缝保留**（broker 长轮询队列，忠实于真 bridge worker），不塌缩成「入队即 spawn」的捷径。

**Why / 为何：** The broker is a **client** of the work-queue, not the queue server; in reality the queue lives cloud-side and the poller on the worker's box — opposite sides of the network. Merging it into the engine would erase exactly the client/server seam that the RC topology is about, and would hide that the worker-launcher is pluggable.

broker 是 work-queue 的**客户端**，不是队列服务端；真世界里队列在云侧、poller 在 worker 机器上——网络两侧。把它揉进 engine 会抹掉 RC 拓扑赖以存在的 client/server 接缝，并埋掉「launcher 可插拔」。

**Rejected / 被否：** Folding the broker into `engine/`. Erases the client/server boundary.

把 broker 折进 `engine/`。抹掉 client/server 边界。

**Realized in / 落地于：** Spec §Target architecture; Stage plans (broker stage).

**Changelog:** 2026-06-27 created （user: "rc-bridge/broker/ 没问题"; poll seam "当然要保留"）.

---

### ADR-006 — `rc-bridge/api` (RC-native adapter) is preserved as a standalone-capable layer
### ADR-006 —— `rc-bridge/api`（RC-native adapter）保留为可独立运行的层

**Status:** Revised · **Decided:** 2026-06-27 (revised same day)

**Statement / 主张：** The RC-native HTTP contract is a thin adapter `rc-bridge/api/` over the shared engine, runnable standalone. A minimal RC server = run `rc-bridge/` alone. "One server for both contracts" = co-mount `rc-bridge/api` and `managed-agents-api` behind one listener, dispatching the overlapping route (`POST /v1/sessions`) on `anthropic-beta`.

RC-native HTTP 契约是共享 engine 之上的薄 adapter `rc-bridge/api/`，可独立运行。最小 RC server = 单跑 `rc-bridge/`。「一个 server 服务两契约」= 把 `rc-bridge/api` 与 `managed-agents-api` co-mount 到一个 listener，重叠路由（`POST /v1/sessions`）按 `anthropic-beta` 分派。

**Why / 为何：** Keeping the adapter separate preserves the ability to ship a minimal RC-only server without dragging in the entire public MA API. Both adapters stay thin and independently testable against their own oracles.

保留独立 adapter，就保住了「不拖入整个公开 MA API 也能交付一个最小 RC-only server」的能力。两个 adapter 各自薄、各自对自己的 oracle 独立可测。

**Rejected / 被否 (this is the revision) / （这就是被修订点）:** An earlier proposal **dissolved** `rc-bridge-api` into a version-branch *inside* `managed-agents-api`'s compat shim. The user rejected it: that couples "I just want a standalone RC server" to "I must instantiate the whole MA API." Reverted to a preserved, separate adapter.

更早的一个提案把 `rc-bridge-api` **溶解**进 `managed-agents-api` 兼容 shim 里的一个版本分支。用户否决：那会把「我只要一个 standalone RC server」耦合到「我必须实例化整个 MA API」。撤回为「保留、独立的 adapter」。

**Realized in / 落地于：** Spec §Target architecture; §One-server composition.

**Changelog:**
- 2026-06-27 (a) proposed: collapse `rc-bridge-api` into a version-branch of `managed-agents-api`.
- 2026-06-27 (b) **revised** (user correction): keep `rc-bridge/api/` as a separate, standalone-capable adapter; unify only by sharing the engine + optional co-mount.

---

## Naming / 命名

### ADR-007 — `ingress` → `ccr-ingress`; described as "no durable resource state, only transient connection state"
### ADR-007 —— `ingress` → `ccr-ingress`；表述为「不持久资源状态、仅瞬态连接态」

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Rename `ingress` to `ccr-ingress` (the CCR/BYOC worker data plane). In docs, describe it as holding **no durable resource state, only transient connection/stream state** (epoch, sequence, in-flight tool-MITM/capability state) — not as "stateless".

把 `ingress` 改名 `ccr-ingress`（CCR/BYOC worker 数据面）。文档里表述为**不持久任何资源状态、仅瞬态连接/流状态**（epoch、序号、在途 tool-MITM/capability 态）——不是「stateless」。

**Why / 为何：** "Stateless" over-claims; the data plane carries real transient per-connection state. The accurate framing is "no resource catalog, transient connection state only."

「stateless」夸大了；数据面确实携带真实的瞬态 per-connection 状态。准确表述是「无资源目录、仅瞬态连接态」。

**Realized in / 落地于：** Spec §Migration map; doc rewrites (README/roles).

**Changelog:** 2026-06-27 created （user: "ccr-ingress 不是无状态的…采用更准确的措辞"）.

---

### ADR-008 — Execution backends are named `driver`, not `sink`
### ADR-008 —— 执行后端命名 `driver`，不用 `sink`

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** `ma-cloud-driver` / `ma-bridge-driver` (not `*-sink`).

`ma-cloud-driver` / `ma-bridge-driver`（不用 `*-sink`）。

**Why / 为何：** "sink" reads as a data drain; these are execution backends. `driver` is clearer for "the thing that drives a session's execution."

「sink」读作数据汇；这些是执行后端。`driver` 更清楚地表达「驱动一个 session 执行的东西」。

**Rejected / 被否：** `ma-cloud-sink` / `ma-bridge-sink`.

**Changelog:** 2026-06-27 created （user: "不用 sink，用 driver"）.

---

## Protocol & version / 协议与版本

### ADR-009 — Canonical model = 2026-04; backward compatibility via a dedicated in-code seam `api-compat`
### ADR-009 —— 规范模型 = 2026-04；向后兼容靠专门的代码内缝 `api-compat`

**Status:** Revised · **Decided:** 2026-06-27 (refined same day)

**Statement / 主张：** The engine's internal canonical model is `managed-agents-2026-04-01`. Version differences are absorbed at the edge by an in-code compat layer that dispatches on the `anthropic-beta` header. `managed-agents-api/api-compat/` is a **dedicated module, pre-seeded as a seam even while unused** — identity passthrough today, with a registration point (`register('2025-11', …)`) and a per-version contract test for each branch added later.

engine 内部规范模型是 `managed-agents-2026-04-01`。版本差异在边界由一个按 `anthropic-beta` 头分派的代码内兼容层吸收。`managed-agents-api/api-compat/` 是一个**专门模块、即使现在没用上也先埋成缝**——现态直通，带注册点（`register('2025-11', …)`）和「每登记一版配一个契约测试」。

**Why / 为何：** A dedicated compat home is the **anti-sprawl** measure: version-conditional logic cannot leak into route handlers because there is exactly one place for it. Empirically the work-queue is one subsystem across versions (`WorkPoller`/`reclaim_older_than_ms` shared, the 2.1.191 binary embeds both `self_hosted` and `managed-agents-2026-04-01`), so the seam is thin — mostly request/response shaping, not mechanism.

专门的兼容之家是**反摊大饼**手段：版本条件逻辑漏不进路由处理器，因为它只有一个落点。实证上 work-queue 是跨版本的同一子系统（`WorkPoller`/`reclaim_older_than_ms` 共享，2.1.191 binary 同时内嵌 `self_hosted` 与 `managed-agents-2026-04-01`），故缝很薄——多是 req/resp 塑形，而非机制。

**Rejected / 被否 (this is the revision) / （这就是被修订点）:** "Unify on 2026-04 and drop the older `environments-2025-11-01` wire." That would erase a faithful reconstruction of a real, distinct wire that `claude remote-control` actually speaks. Refined to: 2026-04 as the **canonical internal model**, with the older wire preserved as a thin edge adapter (ADR-006) + the compat seam.

「统一到 2026-04，丢掉旧的 `environments-2025-11-01` wire」。那会抹掉对一条真实、独立、`claude remote-control` 确实在说的 wire 的忠实重建。精炼为：2026-04 作**规范内部模型**，旧 wire 作薄边界 adapter（ADR-006）+ 兼容缝保留。

**Realized in / 落地于：** Spec §Cross-cutting: version compatibility; `managed-agents-api/api-compat/`.

**Changelog:**
- 2026-06-27 (a) proposed: "统一基于 2026-04 协议版本".
- 2026-06-27 (b) **revised** (user: in-code compat layer dispatched on protocol version): canonical 2026-04 model + `api-compat` seam absorbing other versions.

---

### ADR-010 — No proactive old-version testing; point-fix known inconsistencies only; never sprawl on backward compat
### ADR-010 —— 不主动全测旧版；只点修已知不一致；绝不在向后兼容上摊大饼

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Build everything to the 2026-04 canonical shapes. Do **not** proactively enumerate `2025-11` deltas. Add a `2025-11` branch + contract test in `api-compat` **only where a real client actually chokes**.

一切按 2026-04 规范形状建。**不**主动枚举 `2025-11` 的 delta。**只在真客户端实际 choke 处**，才往 `api-compat` 加 `2025-11` 分支 + 契约测试。

**Why / 为何：** Backward-compat breadth is unbounded and mostly speculative; the empirical evidence says the mechanism is shared, so default to identity and patch the few real divergences as they surface.

向后兼容的广度无界且多属臆测；实证说机制共享，故默认 identity、待真分歧浮现再逐点补。

**Realized in / 落地于：** Spec §Cross-cutting: version compatibility; §Testing strategy.

**Changelog:** 2026-06-27 created （user: "只对已知的不一致单独测试"; "以 2026-04 为准，事后发现不一致再单点处理，绝不在向后兼容上摊大饼"）.

---

## Runtime / 运行时

### ADR-011 — Unify on Bun
### ADR-011 —— 统一使用 Bun

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** All members run on Bun. Port `control`'s remaining `node test-selfcheck.mjs` path off Node.

所有成员跑在 Bun 上。把 `control` 残留的 `node test-selfcheck.mjs` 路径从 Node 迁出。

**Why / 为何：** Low risk and partly proven — the heavy joint E2E already runs under Bun (`#!/usr/bin/env bun`, "control's server (node:http; bun runs it)"). The Node APIs `control` uses (`node:{child_process,crypto,http,url,path,fs,os}`) are all Bun-compatible. The `node` invocations to switch are control's 4 `package.json` scripts **plus** the in-scenario `spawn('node', …)` calls in `scenarios/{spawn-contract,e2e-joint}.mjs` — enumerated in Stage 2, not a single call.

低风险且半数已验证——重路径联合 E2E 已在 Bun 下跑（`#!/usr/bin/env bun`、"control's server （node:http; bun runs it）"）。`control` 用到的 Node API（`node:{child_process,crypto,http,url,path,fs,os}`）全 Bun 兼容。需切的 `node` 调用是 control 的 4 个 `package.json` 脚本**加上** `scenarios/{spawn-contract,e2e-joint}.mjs` 里的 `spawn('node', …)`——Stage 2 逐一列出,非单一调用。

**Rejected / 被否：** Keeping `control` on Node.

**Changelog:** 2026-06-27 created （user: "统一使用 bun"）.

---

## Migration & quality bar / 迁移与质量门槛

### ADR-012 — Full migration, no backward compatibility to the existing code structure
### ADR-012 —— 全面迁移，对现有代码结构零向后兼容

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Migrate all existing code into the new structure. Do **not** keep the old `ingress/` `control/` `sessions/` directories as aliases or compat shims. This is a structural re-org, executed once.

把所有现有代码迁进新结构。**不**保留旧的 `ingress/` `control/` `sessions/` 目录作别名或兼容垫片。这是一次性的结构重组。

**Why / 为何：** The old top-level layout is the thing being replaced; aliasing it would defeat the clarity the restructure buys. (Distinct from ADR-009/010, which concern *protocol* backward-compat, not *code-structure* backward-compat.)

旧顶层布局正是被取代的对象；给它做别名会抵消重构带来的清晰。（与 ADR-009/010 区分：那两条关乎*协议*向后兼容，不是*代码结构*向后兼容。）

**Realized in / 落地于：** Spec §Migration map; all stage plans.

**Changelog:** 2026-06-27 created （user: "现有的代码全面迁移，不做任何针对现有代码的向后兼容"）.

---

### ADR-013 — Quality bar: preliminary-mature & durable, not a POC
### ADR-013 —— 质量门槛：初步成熟且持久，而非 POC

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** The target is a **preliminary-mature, usable** third-party remote stack. Internal modules must be comprehensive, practical, and durable — not concept-proof shells. Concretely this means closing the backend-breadth gaps the analysis surfaced where they are load-bearing for "usable": durable persistence (not pure in-memory), resource collection/list + pagination, a real lease-reclaiming work-queue (not claim-once `shift()`), referential-integrity checks, and the per-driver execution paths actually wired.

目标是一个**初步成熟、可用**的第三方远端栈。内部模块要全面、实用、持久——不是概念验证空壳。具体指：在对「可用」承重处，补上分析暴露的后端广度缺口：持久化（非纯内存）、资源集合/list + 分页、真正带租约回收的 work-queue（非 claim-once `shift()`）、引用完整性校验、各 driver 执行路径真正接通。

**Why / 为何：** A POC proves a wire; a usable stack survives restarts, enumerates its resources, reclaims dead work, and rejects dangling references. "Durable" is an explicit goal axis, not a nice-to-have.

POC 证明一条 wire；可用的栈能扛重启、能枚举资源、能回收死工作、能拒绝悬挂引用。「持久」是显式目标轴，不是锦上添花。

**Non-goal / 非目标：** Gold-plating beyond "preliminary mature" — the bar is usable-and-durable, not feature-complete-vs-Anthropic. Each module's maturity bar is enumerated in the spec, not left to taste.

不做超出「初步成熟」的镀金——门槛是可用且持久，不是对标 Anthropic 功能完备。每个模块的成熟门槛在 spec 里逐项列明，不靠品味。

**Realized in / 落地于：** Spec §Per-module maturity bar.

**Changelog:** 2026-06-27 created （user: "建立初步成熟可用的第三方远端支持，不是 POC…内部模块要全面、实用、持久"）.

---

### ADR-014 — Horizontal × vertical modularization is the health criterion
### ADR-014 —— 水平 × 垂直模块化是健康标准

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Good vertical (by product surface) and horizontal (by layer within a surface) decomposition is the explicit measure of healthy growth, and the guard rail for every structural choice. Extensibility test: adding a new surface (Teleport/web) is a new pillar; adding a new protocol version is one `register()` in `api-compat` — neither disturbs existing cores.

良好的垂直（按产品面）与水平（按面内分层）分解是健康成长的显式度量，也是每个结构选择的护栏。可扩展性检验：加新面（Teleport/web）是加一根支柱；加新协议版本是 `api-compat` 里一次 `register()`——都不扰动既有核心。

**Realized in / 落地于：** Spec §Target architecture; §Extensibility.

**Changelog:** 2026-06-27 created （user: "模块化和扩展性…良好的水平和垂直的模块划分是健康发展的关键"）.

---

### ADR-015 — Explicit decisions are tracked as a first-class document; stability/churn is an audit & roadmap axis
### ADR-015 —— 显式决策做成一等文档；稳定/反复是审核与路线图轴

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** This document exists. Every explicit user judgment becomes an ADR. The stability dashboard tracks revisions per decision; reviewers use churn to locate unstable design areas, and the roadmap draws from both the `Open` items and the high-churn items.

本文档存在。每个显式用户判断都成为一条 ADR。稳定性仪表盘按决策追踪修订；复审者用反复度定位不稳定设计区，路线图同时取材于 `Open` 项与高反复项。

**Realized in / 落地于：** This file + the dashboard below; referenced from the spec header.

**Changelog:** 2026-06-27 created （user: "用户的显式判断等要成为专门的决策文档，决策的稳定与变迁是重要的审核考察标准与进一步改进路线图的基础"）.

---

### ADR-016 — One canonical data plane: `control`'s standalone `data-plane.mjs` is subsumed by `ccr-ingress`
### ADR-016 —— 单一规范数据面：`control` 自带的 `data-plane.mjs` 并入 `ccr-ingress`

**Status:** Accepted · **Decided:** 2026-06-27

**Statement / 主张：** Today there are **two** worker data-plane implementations: `control/src/data-plane.mjs` (a permissive, no-TLS "observatory" used by `control/src/server.mjs`) and the real `ingress` data plane (TLS + capabilities, consumed by the joint E2E). The migration keeps **one**: `ccr-ingress` is the single canonical data plane. `control`'s observatory variant is not carried over as a separate implementation; any in-process convenience it offered is provided by `ccr-ingress` directly.

如今存在**两套** worker 数据面实现：`control/src/data-plane.mjs`（一个宽松、无 TLS 的「observatory」，被 `control/src/server.mjs` 用）和真正的 `ingress` 数据面（TLS + capabilities，被联合 E2E 消费）。迁移只保**一套**:`ccr-ingress` 是唯一规范数据面。`control` 的 observatory 变体不作为独立实现保留；它提供的进程内便利由 `ccr-ingress` 直接给出。

**Why / 为何：** A maturation goal (ADR-013) is no redundant shells. Two divergent data-plane implementations is exactly the kind of duplication that drifts; consolidating onto `ccr-ingress` makes the real-worker path and the `bridge-driver` path share one wire implementation with one fidelity oracle.

成熟化目标（ADR-013）之一是「无冗余空壳」。两套分叉的数据面实现正是会漂移的那种重复；统一到 `ccr-ingress`，让真 worker 路径与 `bridge-driver` 路径共享一套 wire 实现、一个保真 oracle。

**Realized in / 落地于：** Spec §Migration map (control split); `rc-bridge` consumes `ccr-ingress` for all data-plane traffic.

**Changelog:** 2026-06-27 created (discovered during migration-surface grounding; folds into the "one data plane" principle of ADR-002/ADR-013).

---

## Stability dashboard / 稳定性仪表盘

The audit surface. `Revisions` counts how many times a decision changed during design — higher = more churn = a design area that was harder to settle (review it harder; watch it on the roadmap).

审核面。`Revisions` 数一个决策在设计期改了几次——越高 = 越反复 = 越难定的设计区（复审更狠；路线图盯紧）。

| ID | Decision (short) | Status | Decided | Revisions | Stability |
|----|------------------|--------|---------|-----------|-----------|
| ADR-001 | Split by wire-surface, not function | Accepted | 2026-06-27 | 0 | stable |
| ADR-002 | 3 pillars; ccr-ingress parallel | Accepted | 2026-06-27 | 0 | stable |
| ADR-003 | rc-bridge = engine/api/broker | Accepted | 2026-06-27 | 0 | stable |
| ADR-004 | ma-api = routes/api-compat/2 drivers | Accepted | 2026-06-27 | 0 | stable |
| ADR-005 | broker distinct; poll seam kept | Accepted | 2026-06-27 | 0 | stable |
| ADR-006 | rc-bridge/api preserved standalone | **Revised** | 2026-06-27 | 1 | settled-after-1 |
| ADR-007 | ingress → ccr-ingress; wording | Accepted | 2026-06-27 | 0 | stable |
| ADR-008 | driver not sink | Accepted | 2026-06-27 | 0 | stable |
| ADR-009 | canonical 2026-04 + api-compat seam | **Revised** | 2026-06-27 | 1 | settled-after-1 |
| ADR-010 | point-fix compat, no sprawl | Accepted | 2026-06-27 | 0 | stable |
| ADR-011 | unify on Bun | Accepted | 2026-06-27 | 0 | stable |
| ADR-012 | full migration, no code back-compat | Accepted | 2026-06-27 | 0 | stable |
| ADR-013 | preliminary-mature, durable, not POC | Accepted | 2026-06-27 | 0 | stable |
| ADR-014 | horizontal × vertical modularization | Accepted | 2026-06-27 | 0 | stable |
| ADR-015 | decisions tracked; churn = audit axis | Accepted | 2026-06-27 | 0 | stable |
| ADR-016 | one data plane; control's subsumed | Accepted | 2026-06-27 | 0 | stable |

**Roadmap reading / 路线图解读：** The two `Revised` decisions (ADR-006 standalone-RC adapter, ADR-009 version-compat seam) both concern the **API-vs-engine boundary** — that boundary churned twice in one session, flagging it as the design's most delicate seam. Watch it: the first real `2025-11` inconsistency that lands in `api-compat`, or the first attempt to co-mount both adapters, is where this could re-open. Everything else settled on first pass.

两条 `Revised` 决策（ADR-006 standalone-RC adapter、ADR-009 版本兼容缝）都关乎 **API-vs-engine 边界**——该边界一会话内反复两次，标记它为本设计最微妙的缝。盯紧它：第一条真正落进 `api-compat` 的 `2025-11` 不一致，或第一次尝试 co-mount 两个 adapter，就是它可能重开之处。其余均一次定稿。

## Open questions / 待决问题

None blocking. Future surfaces (Teleport, Claude Code on the web) are deferred new pillars per ADR-014, not open questions on the current structure.

无阻塞项。未来面（Teleport、Claude Code on the web）按 ADR-014 是推迟的新支柱，不是当前结构上的待决问题。
