# Spec — `claude-remote-3rd` restructure & maturation
# 规格 —— `claude-remote-3rd` 重构与成熟化

**Status:** Draft for review · **Decisions:** [`docs/decisions/2026-06-27-restructure-and-maturation.md`](../decisions/2026-06-27-restructure-and-maturation.md) (ADR-001…016) · **Convention:** bilingual, English paragraph first then Chinese; code/trees/tables stay technical.

> **Update 2026-06-29:** the "preliminary-mature, **not production**" non-goal (§1) was later superseded — the stack was production-hardened (observability, perimeter, persistence perf) while preserving Role-4 semantics. The current posture and its ADRs (017–020) live in [`docs/decisions/2026-06-29-production-hardening.md`](../decisions/2026-06-29-production-hardening.md); ADR-013's durability bar is unchanged. This spec remains accurate for the restructure itself.
>
> **2026-06-29 更新:** 「初步成熟、**非生产**」非目标(§1)后被取代——整栈已生产硬化(可观测、周界、持久化性能),同时保留 Role-4 语义。当前定位与其 ADR(017–020)见 [`docs/decisions/2026-06-29-production-hardening.md`](../decisions/2026-06-29-production-hardening.md);ADR-013 的durability门槛不变。本 spec 对重构本身仍准确。

This spec turns the three reverse-engineering members (`ingress` / `control` / `sessions`) into a **preliminary-mature, durable** third-party remote stack, organized as three vertical pillars with clean horizontal layers. It is the single source of truth that the stage plans and per-stage prompts execute against. Every structural choice here traces to a numbered ADR in the decision record.

本规格把三个逆向成员（`ingress` / `control` / `sessions`）变成一个**初步成熟、持久**的第三方远端栈，组织为三根垂直支柱、每根有清晰的横向分层。它是 stage plans 与 per-stage prompts 据以执行的唯一权威源。这里每个结构选择都可追溯到决策记录里一条编号 ADR。

---

## 1. Goal & non-goals / 目标与非目标

**Goal.** A usable, durable stack that faithfully impersonates three surfaces of Claude Code's one cloud engine: the CCR worker data plane, the Remote Control bridge, and the public Managed Agents `/v1/sessions` API. "Usable & durable" (ADR-013) means: survives restarts (persistence), enumerates its resources (collections + pagination), reclaims dead work (lease-reclaiming queue), rejects dangling references (referential integrity), and actually wires every execution path end to end. Not a POC.

**目标。** 一个可用、持久的栈，忠实冒充 Claude Code 同一套云引擎的三个面：CCR worker 数据面、Remote Control bridge、公开 Managed Agents `/v1/sessions` API。「可用且持久」（ADR-013）意味着：扛得住重启（持久化）、能枚举资源（集合 + 分页）、能回收死工作（带租约回收的队列）、能拒绝悬挂引用（引用完整性）、且每条执行路径真正端到端接通。不是 POC。

**Non-goals.** (1) Feature-completeness versus Anthropic's real backend — the bar is preliminary-mature, not exhaustive. (2) Protocol backward-compat breadth — build to the 2026-04 canonical model; point-fix only known divergences, never sprawl (ADR-009/010). (3) Forging the model/inference channel — that stays user-owned and out of scope (sealed, per the decision record's roles boundary). (4) Preserving the old `ingress/`·`control/`·`sessions/` layout as aliases — full migration, no code-structure back-compat (ADR-012).

**非目标。**（1）对标 Anthropic 真后端的功能完备——门槛是初步成熟，不是穷尽。（2）协议向后兼容的广度——按 2026-04 规范模型建；只点修已知分歧，绝不摊大饼（ADR-009/010）。（3）伪造 model/推理渠道——它保持用户自管、属域外（按角色边界封死）。（4）把旧的 `ingress/`·`control/`·`sessions/` 布局留作别名——全面迁移，代码结构零向后兼容（ADR-012）。

## 2. Target architecture / 目标架构

Three vertical pillars (by impersonated wire surface, ADR-001/002), each with horizontal layers (ADR-003/004). Dependencies point strictly downward; `ccr-ingress` is the foundation and sits parallel to `rc-bridge`, never nested in it.

三根垂直支柱（按冒充的 wire 面，ADR-001/002），每根带横向分层（ADR-003/004）。依赖严格向下；`ccr-ingress` 是地基、与 `rc-bridge` 平行，绝不嵌进它。

```
claude-remote-3rd/
├── ccr-ingress/             # PILLAR 1 — CCR/BYOC worker data plane (ccr-byoc-2025-07-29)
│   ├── src/                 #   transport (TLS SSE in + POST out), protocol, driver, spawn, wire-log
│   ├── src/capabilities/    #   tool-MITM, mcp-inject, hooks  (the control-surface capabilities)
│   ├── bin/                 #   ingress server + drive entrypoints
│   └── (findings/, certs/, test-selfcheck)
│
├── rc-bridge/               # PILLAR 2 — RC bridge; run whole = standalone RC server
│   ├── engine/              #   core: work-queue (lease-reclaim) + worker lifecycle + state + PERSISTENCE
│   │                        #         canonical 2026-04 model, version-agnostic
│   ├── api/                 #   RC-native HTTP adapter (environments-2025-11-01): register, work-poll/ack, sessions
│   │                        #         + operator surface (non-protocol driver: inspect/inject/queue)
│   ├── broker/              #   poll→spawn glue: long-poll the queue, spawn a real claude worker
│   │                        #         consumes ../ccr-ingress spawn contract; worker connects into ccr-ingress
│   └── (scenarios/, test-selfcheck)
│
└── managed-agents-api/      # PILLAR 3 — public Managed Agents /v1/sessions API (managed-agents-2026-04-01)
    ├── core/                #   store (PERSISTED), ids, sse, types  — the resource catalog
    ├── routes/              #   version-agnostic 2026-04 handlers (agents/environments/sessions/events)
    ├── api-compat/          #   version-negotiation seam (dispatch on anthropic-beta); identity now (ADR-009)
    ├── cloud-driver/        #   execution backend A: in-process claude via stdio (server-runs-loop)
    ├── bridge-driver/       #   execution backend B: delegate to ../rc-bridge (dispatch-to-worker)
    └── (reverse-engineering/, test/)
```

**Dependency DAG / 依赖图:** `ccr-ingress` (0 deps) ← `rc-bridge` (engine→nothing; broker→ccr-ingress; api→engine) ; `managed-agents-api` (routes→core; cloud-driver→core; bridge-driver→`rc-bridge`+`ccr-ingress`; api-compat→nothing). No cycles. `managed-agents-api` and `rc-bridge/api` are two adapters over executable cores; `ccr-ingress` is the shared data plane both bridge paths use.

**依赖图:** `ccr-ingress`（0 依赖）← `rc-bridge`（engine→无；broker→ccr-ingress；api→engine）；`managed-agents-api`（routes→core；cloud-driver→core；bridge-driver→`rc-bridge`+`ccr-ingress`；api-compat→无）。无环。`managed-agents-api` 与 `rc-bridge/api` 是可执行核心之上的两个 adapter；`ccr-ingress` 是两条 bridge 路径共用的数据面。

## 3. Per-module responsibility & maturity bar / 各模块职责与成熟度门槛

Each module lists what it owns and the **concrete** bar it must clear to count as "preliminary mature" (ADR-013). The bar is the acceptance criteria the stage plans test against — not aspirations.

每个模块列出它拥有什么，以及算「初步成熟」必须越过的**具体**门槛（ADR-013）。门槛即 stage plans 据以测试的验收标准——不是愿景。

### 3.1 `ccr-ingress` (data plane) / 数据面

**Owns:** the worker session-ingress wire — TLS SSE inbound to the worker, POST/PUT outbound from it; the protocol framing; the spawn contract (`spawnArgsFor`/`spawnEnvFor`); the control-surface capabilities (tool-MITM, mcp-inject, hooks). Holds **no durable resource state, only transient connection/stream state** (epoch, sequence, in-flight capability state) — ADR-007.

**拥有:** worker session-ingress wire——对 worker 的 TLS SSE 入站、worker 的 POST/PUT 出站；协议帧；spawn 契约（`spawnArgsFor`/`spawnEnvFor`）；控制面 capabilities（tool-MITM、mcp-inject、hooks）。**不持久任何资源状态、仅瞬态连接/流状态**（epoch、序号、在途 capability 态）——ADR-007。

**Maturity bar:** (a) the existing 3-tier byte-guard self-check stays green after the rename and Bun unification; (b) it is the **single** data plane — `control`'s former standalone observatory is gone, its in-process convenience provided here (ADR-016); (c) runs under Bun.

**成熟度门槛:**（a）改名 + Bun 统一后，既有三层字节守门自检仍绿；（b）它是**唯一**数据面——`control` 旧的独立 observatory 移除、其进程内便利由此处提供（ADR-016）；（c）跑在 Bun 下。

### 3.2 `rc-bridge` (RC server) / RC 服务端

**Owns three layers.** `engine/`: the work-queue, worker lifecycle, and bridge state, on the canonical 2026-04 model. `api/`: the RC-native HTTP contract (`environments-2025-11-01`) — `POST /v1/environments/bridge`, `GET …/work/poll`, `POST …/work/{id}/ack|stop|heartbeat`, `POST /v1/sessions` — plus the operator surface (`_state`, inject-turn, queue-work; explicitly non-protocol). `broker/`: registers an environment, long-polls the queue, spawns a real `claude` worker per item via the `ccr-ingress` spawn contract.

**拥有三层。** `engine/`：work-queue、worker lifecycle、bridge 状态，基于规范 2026-04 模型。`api/`：RC-native HTTP 契约（`environments-2025-11-01`）——`POST /v1/environments/bridge`、`GET …/work/poll`、`POST …/work/{id}/ack|stop|heartbeat`、`POST /v1/sessions`——外加 operator 面（`_state`、注入回合、入队工作；明确非协议）。`broker/`：注册 environment、长轮询队列、按 `ccr-ingress` spawn 契约为每个工作项 spawn 真 `claude` worker。

**Maturity bar:** (a) the work-queue does **real lease-reclaim** — a work item claimed by a worker that dies (no heartbeat within `reclaim_older_than_ms`) is re-queued, not lost (replaces claim-once `shift()`); (b) engine state is **persisted** so a restart resumes environments/sessions/queue, not a blank slate; (c) running `rc-bridge/` whole serves a standalone RC server and the spawn-contract self-check stays byte-green; (d) the existing real-worker joint E2E (`assistant: "E2E-OK"`) passes against the restructured layout; (e) Bun.

**成熟度门槛:**（a）work-queue 做**真租约回收**——被一个死掉的 worker（`reclaim_older_than_ms` 内无心跳）认领的工作项被重新入队、不丢失（取代 claim-once `shift()`）；（b）engine 状态**持久化**，重启后续上 environments/sessions/队列、而非白板；（c）整体跑 `rc-bridge/` 即提供一个 standalone RC server，且 spawn-契约自检仍字节级绿；（d）既有真 worker 联合 E2E（`assistant: "E2E-OK"`）在重构后布局上通过；（e）Bun。

### 3.3 `managed-agents-api` (public MA API) / 公开 MA API

**Owns five layers.** `core/`: the persisted resource catalog (agents, environments, sessions, events) + ids/sse/types. `routes/`: version-agnostic 2026-04 handlers. `api-compat/`: the version-negotiation seam. `cloud-driver/`: in-process claude executor (stdio + the claude↔MA event translation). `bridge-driver/`: delegates execution to `rc-bridge`. `POST /v1/sessions` dispatches to a driver by environment type (ADR-004).

**拥有五层。** `core/`：持久化资源目录（agents、environments、sessions、events）+ ids/sse/types。`routes/`：版本无关的 2026-04 处理器。`api-compat/`：版本协商缝。`cloud-driver/`：进程内 claude 执行器（stdio + claude↔MA 事件翻译）。`bridge-driver/`：把执行委派给 `rc-bridge`。`POST /v1/sessions` 按 environment 类型分流到 driver（ADR-004）。

**Maturity bar:** (a) the official `@anthropic-ai/sdk` drives it end to end (the existing SDK-oracle suite stays green); (b) **collections + pagination** — `GET /v1/agents`, `/v1/sessions` list endpoints exist and paginate; (c) the catalog is **persisted** across restart; (d) **referential integrity** — creating a session with an unknown `environment_id` or `agent` is rejected (not silently stubbed); (e) **both drivers wired** — `cloud-driver` runs the in-proc happy path (today's behavior) and `bridge-driver` drives a session through `rc-bridge`+`ccr-ingress` to a real turn, selected by env type; (f) `api-compat` exists as a seam with an identity 2026-04 branch and a `register()` point (ADR-009); (g) Bun.

**成熟度门槛:**（a）官方 `@anthropic-ai/sdk` 端到端驱动它（既有 SDK-oracle 套件仍绿）；（b）**集合 + 分页**——`GET /v1/agents`、`/v1/sessions` 列表端点存在并分页；（c）目录**跨重启持久化**；（d）**引用完整性**——用未知 `environment_id` 或 `agent` 建 session 被拒（不静默造空壳）；（e）**两个 driver 都接通**——`cloud-driver` 跑进程内 happy path（今日行为）、`bridge-driver` 经 `rc-bridge`+`ccr-ingress` 把一个 session 驱动到真回合，按 env 类型选择；（f）`api-compat` 作为缝存在，带 identity 2026-04 分支与一个 `register()` 点（ADR-009）；（g）Bun。

## 4. Migration map / 迁移映射

Old → new, file-level. The only cross-module code coupling is `control → ingress` (3 files); everything else is moves + import-path rewrites + doc-link/mermaid/`package.json` updates. No code-structure back-compat (ADR-012).

旧 → 新，文件级。唯一跨模块代码耦合是 `control → ingress`（3 个文件）；其余都是移动 + import 路径重写 + 文档链接/mermaid/`package.json` 更新。代码结构零向后兼容（ADR-012）。

| Current / 现有 | → New / 新 | Action / 动作 |
|---|---|---|
| `ingress/**` | `ccr-ingress/**` | move; internal `../protocol` imports unchanged; rename pkg `ccr-third-party-ingress`→`ccr-ingress`; Bun |
| `control/src/{state,work}.mjs` | `rc-bridge/engine/` | move + **mature**: lease-reclaim queue, persistence |
| `control/src/control-plane.mjs` | `rc-bridge/api/` | move (RC-native HTTP) |
| `control/src/{server,operator,http-util,log}.mjs` | `rc-bridge/api/` | move; server drops data-plane wiring |
| `control/src/orchestrator.mjs` + `control/bin/orchestrator.mjs` | `rc-bridge/broker/` | move; rewrite `../../ingress/src/spawn.mjs` → `../../ccr-ingress/src/spawn.mjs` |
| `control/bin/server.mjs` | `rc-bridge/api/bin.mjs` | move; rewrite `../src/server.mjs` import; switch `node`→`bun` |
| `control/bin/drive.mjs` | `rc-bridge/broker/drive.mjs` | move (operator CLI: state/queue-work/say); switch `node`→`bun` |
| `control/src/data-plane.mjs` | **delete** | subsumed by `ccr-ingress` (ADR-016) |
| `control/scenarios/{e2e-joint,spawn-contract}.mjs` | `rc-bridge/scenarios/` | move; rewrite all 6 `../../ingress/...` imports + cert path → `ccr-ingress` |
| `control/test-selfcheck.mjs`, `test-stub-worker.mjs` | `rc-bridge/` | move; rewrite `../ingress/src/spawn.mjs` → `../ccr-ingress/src/spawn.mjs` |
| `sessions/src/server.ts` | `managed-agents-api/routes/` | split into handlers; **mature**: list/pagination, referential integrity |
| `sessions/src/{session,translate}.ts` | `managed-agents-api/cloud-driver/` | move (in-proc executor) |
| `sessions/src/{store,ids,sse,types}.ts` | `managed-agents-api/core/` | move + **mature**: persistence, list APIs in store |
| *(new)* | `managed-agents-api/api-compat/` | create seam (identity + `register()`) |
| *(new)* | `managed-agents-api/bridge-driver/` | create; delegate to `rc-bridge` |
| `sessions/test/**` | `managed-agents-api/test/**` | move; keep SDK-oracle suite |
| root `package.json`, README mermaid + links, `docs/roles.md`, `ROADMAP.md`, `CHANGELOG.md`, per-member READMEs | rewrite | doc-surface migration (Stage 5) |

**Known reference surface to rewrite (grounded):** code imports — `control/src/orchestrator.mjs:14`, `control/test-selfcheck.mjs:17`, `control/scenarios/e2e-joint.mjs:14-18,26,47`; docs — README §nodes 25-28 (mermaid) + links 33-35/90-92/122, `docs/roles.md` 25-27 + 4-6, `control/README.md` 4/6/14/16, `ingress/README.md` 7; `package.json` ×4 (names + scripts). Stage 5 re-greps the repo root for any missed occurrence before closing.

**已知待重写引用面（已核实）:** 代码 import——`control/src/orchestrator.mjs:14`、`control/test-selfcheck.mjs:17`、`control/scenarios/e2e-joint.mjs:14-18,26,47`；文档——README §节点 25-28（mermaid）+ 链接 33-35/90-92/122、`docs/roles.md` 25-27 + 4-6、`control/README.md` 4/6/14/16、`ingress/README.md` 7；`package.json` ×4（名称 + 脚本）。Stage 5 收尾前重新 grep 仓库根，捕捉任何遗漏。

## 5. Cross-cutting concerns / 横切关注

**Version compatibility (ADR-009/010).** The engine and routes speak the 2026-04 canonical model only. `api-compat/` is the one place that reads `anthropic-beta` and maps non-canonical request/response shapes to/from canonical. Today it is identity passthrough with a `register(version, {toCanonical, fromCanonical})` point and a per-registered-version contract test. We do **not** enumerate `2025-11` deltas up front; a branch is added only when a real client chokes. `rc-bridge/api` is itself the single-version `2025-11` edge and needs no sub-seam.

**版本兼容（ADR-009/010）。** engine 与 routes 只说 2026-04 规范模型。`api-compat/` 是唯一读 `anthropic-beta`、把非规范 req/resp 形状与规范互相映射的地方。今日它是 identity 直通，带一个 `register(version, {toCanonical, fromCanonical})` 点和「每登记版本一个契约测试」。我们**不**预先枚举 `2025-11` 的 delta；只在真客户端 choke 时加分支。`rc-bridge/api` 本身就是单版本 `2025-11` 边，无需子缝。

**Persistence (ADR-013).** Both `rc-bridge/engine` state and `managed-agents-api/core` catalog persist across restart. Each store keeps its own shape (see the Store-shape correction below — they are not one uniform interface); the durable backend behind each is a single small file-backed JSON adapter (acceptable for "preliminary mature" — survival across restart, not scale). In-memory stays the default for tests so existing suites are untouched.

**持久化（ADR-013）。** `rc-bridge/engine` 状态与 `managed-agents-api/core` 目录都跨重启持久化。每个 store 保持自己的形状（见下方 Store 形状更正——它们不是一个统一接口）；各自背后的持久后端是一个小的文件 JSON adapter（对「初步成熟」可接受——扛重启、不是规模）。测试默认内存，既有套件不动。

**Testing & oracles.** Each member keeps its own oracle (no aggregate runner): `ccr-ingress` — byte-guard self-check; `rc-bridge` — spawn-contract byte self-check + real-worker joint E2E; `managed-agents-api` — official `@anthropic-ai/sdk` suite. New maturity features ship TDD: lease-reclaim, persistence-across-restart, list/pagination, referential-integrity rejection, and the `bridge-driver` real-turn each get a failing test first. The `api-compat` seam gets a contract test per registered version.

**测试与 oracle。** 每个成员保留自己的 oracle（无聚合 runner）：`ccr-ingress`——字节守门自检；`rc-bridge`——spawn-契约字节自检 + 真 worker 联合 E2E；`managed-agents-api`——官方 `@anthropic-ai/sdk` 套件。新成熟度特性走 TDD：租约回收、跨重启持久化、list/分页、引用完整性拒绝、`bridge-driver` 真回合各自先写失败测试。`api-compat` 缝按登记版本各配一个契约测试。

**Runtime (ADR-011).** All members on Bun. The Node APIs `control` actually uses — `node:{child_process,crypto,http,url,path,fs,os}` — are all Bun-compatible. The `node` invocations to switch are: `control/package.json`'s 4 scripts (`start`/`orchestrator`/`drive`/`test-selfcheck`) **and** the in-scenario `spawn('node', …)` calls in `control/scenarios/{spawn-contract,e2e-joint}.mjs` (these spawn `bin/server.mjs`/`bin/orchestrator.mjs` as `node` subprocesses). Stage 2 enumerates and switches all of them.

**运行时（ADR-011）。** 所有成员跑 Bun。`control` 实际用到的 Node API——`node:{child_process,crypto,http,url,path,fs,os}`——全 Bun 兼容。需切的 `node` 调用是:`control/package.json` 的 4 个脚本（`start`/`orchestrator`/`drive`/`test-selfcheck`）**以及** `control/scenarios/{spawn-contract,e2e-joint}.mjs` 里的 `spawn('node', …)`（它们把 `bin/server.mjs`/`bin/orchestrator.mjs` 作 `node` 子进程 spawn）。Stage 2 逐一列出并切换。

**Store shape (correction).** The two stores are NOT a single `put/get/list/delete` repository — they have distinct shapes the spec earlier overstated: `rc-bridge/engine` store is `createStore(dataDir) → { state, save }` (raw persisted state the engine mutates), while `managed-agents-api/core` store is the typed `Store` class (`putAgent/getAgent/…/listAgents/listSessions`). Both gain file-backed persistence behind their own shape; they share the *durability mechanism* (file-backed JSON, in-memory default for tests), not one interface.

**Store 形状（更正）。** 两个 store **不是**单一 `put/get/list/delete` repository——它们形状不同（本规格早先夸大了）:`rc-bridge/engine` store 是 `createStore(dataDir) → { state, save }`（engine 直接改的原始持久状态），`managed-agents-api/core` store 是类型化 `Store` 类（`putAgent/getAgent/…/listAgents/listSessions`）。两者各按自己的形状加文件持久化;它们共享的是*持久化机制*（文件 JSON、测试默认内存），不是同一接口。

## 6. One-server composition / 单 server 组合

The pillars run standalone (a minimal RC server = `rc-bridge/` alone; an MA backend = `managed-agents-api/` alone) or co-mounted. Co-mount = one Bun listener mounting both `rc-bridge/api` and `managed-agents-api/routes`; the only overlapping route, `POST /v1/sessions`, is dispatched on `anthropic-beta` via `api-compat`. This realizes "one server, two contracts" without dissolving either adapter (ADR-006).

支柱可独立运行（最小 RC server = 单跑 `rc-bridge/`；MA 后端 = 单跑 `managed-agents-api/`）或 co-mount。Co-mount = 一个 Bun listener 同时挂 `rc-bridge/api` 与 `managed-agents-api/routes`；唯一重叠路由 `POST /v1/sessions` 经 `api-compat` 按 `anthropic-beta` 分派。这实现「一个 server、两套契约」而不溶解任一 adapter（ADR-006）。

## 7. Staging overview / 分阶段总览

Six stages, bottom-up (lower layers first, matching the test order). Each is a separate writing-plans TDD plan with bite-sized tasks and frequent commits; each leaves the tree green and is independently reviewable. Stage N's detailed plan + per-stage prompt live alongside this spec.

六个阶段，自底向上（低层先，匹配测试顺序）。每阶段是一份独立的 writing-plans TDD 计划、含 bite-sized 任务与频繁提交；每阶段都让树保持绿、可独立复审。各阶段的详细计划 + per-stage prompt 与本规格并列存放。

| Stage | Scope / 范围 | Done when / 完成判据 |
|---|---|---|
| 0 | `ingress` → `ccr-ingress`; absorb `control`'s data-plane (ADR-016); Bun | byte-guard self-check green; one data plane |
| 1 | `rc-bridge/engine`: extract state+queue; **lease-reclaim + persistence** | reclaim & restart-resume tests green |
| 2 | `rc-bridge/{api,broker}` over engine; rewrite ingress imports | standalone RC server up; spawn-contract byte-green; joint E2E passes |
| 3 | `managed-agents-api/{core,routes,cloud-driver}`; **list/pagination, persistence, referential integrity** | SDK-oracle suite green incl. new maturity tests |
| 4 | `managed-agents-api/{bridge-driver,api-compat}`; env-type dispatch | bridge-driver real turn via rc-bridge+ccr-ingress; api-compat seam + identity test |
| 5 | composition + doc-surface migration | co-mount story; README/roles/ROADMAP/CHANGELOG/per-member READMEs rewritten; repo-root re-grep clean |

## 8. Extensibility / 可扩展性 (ADR-014)

The horizontal × vertical structure makes the two expected growth directions cheap and core-disturbing-free. A **new surface** (Teleport, Claude Code on the web) is a new top-level pillar reusing `managed-agents-api/core` and/or `ccr-ingress` — not a rewrite of existing ones. A **new protocol version** is one `register()` in `api-compat` plus its contract test — no change to engine, routes, or any core. This is the explicit health criterion the restructure is measured by.

水平 × 垂直结构让两个预期的成长方向都便宜、且不扰动核心。**新面**（Teleport、Claude Code on the web）是一根新顶层支柱、复用 `managed-agents-api/core` 和/或 `ccr-ingress`——不是重写既有。**新协议版本**是 `api-compat` 里一次 `register()` 加其契约测试——engine、routes、任何 core 都不动。这是重构据以衡量的显式健康标准。

## 9. References / 参考

- Decisions: [`docs/decisions/2026-06-27-restructure-and-maturation.md`](../decisions/2026-06-27-restructure-and-maturation.md) — ADR-001…016.
- Conceptual hub: [`docs/roles.md`](../roles.md) — the four-role taxonomy and where each pillar sits.
- Predecessor plan: [`docs/plans/2026-06-26-promote-into-claude-remote-3rd.md`](../plans/2026-06-26-promote-into-claude-remote-3rd.md) — the promotion that created today's layout.
