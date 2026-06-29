# Roadmap / 路线图

Direction for `claude-remote-3rd` beyond the 0.1.0 consolidation. This is a research/learning artifact, so the roadmap is about **deepening coverage and fidelity**, not shipping a product. Items are ordered roughly by value-to-effort.

`claude-remote-3rd` 在 0.1.0 整合之后的方向。这是研究/学习制品,故路线图关于**加深覆盖与保真**,而非交付产品。条目大致按性价比排序。

## Shipped / 已交付

The 2026-06-27 restructure + maturation (decision record: [`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md); spec: [`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md)) closed the backend-breadth gaps that previously lived on this roadmap. Now done:

- **Three-pillar rename.** The members are renamed to match the wire surface each impersonates — `ingress` → `ccr-ingress` (data plane), `control` → `rc-bridge` (RC server), `sessions` → `managed-agents-api` (public Managed Agents `/v1/sessions` backend).
- **Durable persistence.** State survives restart — no longer pure in-memory.
- **Resource collections + pagination.** List endpoints enumerate resources with pagination, not just single-resource fetches.
- **Referential integrity.** Requests citing an unknown environment / agent are rejected instead of dangling.
- **Lease-reclaiming work-queue.** Dead work is reclaimed (`reclaim_older_than_ms`), replacing the claim-once `shift()`.
- **Both execution drivers wired.** `POST /v1/sessions` dispatches by environment type — cloud → in-process `cloud-driver`, bridge → `bridge-driver` (delegates to `rc-bridge`).
- **`api-compat` version seam.** Canonical internal model is `managed-agents-2026-04-01`; version differences are absorbed at the edge by `managed-agents-api/api-compat/`, dispatching on `anthropic-beta`.
- **Bun unification + one-server co-mount.** The members run on a single runtime, and `rc-bridge/api` + `managed-agents-api` co-mount behind one listener. Non-overlapping routes go to their owner; the one overlap, `POST /v1/sessions`, currently falls through to `rc-bridge` first (handle-RC-then-MA). Dispatching that overlap on `anthropic-beta` via `api-compat` is the intended seam — **not yet wired** (see Near term).

2026-06-27 的重构 + 成熟化(决策记录:[`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md);spec:[`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md))收口了原先挂在本路线图上的后端广度缺口。现已完成:

- **三支柱改名。** 成员按各自冒充的 wire 面改名——`ingress` → `ccr-ingress`(数据面)、`control` → `rc-bridge`(RC server)、`sessions` → `managed-agents-api`(公开 Managed Agents `/v1/sessions` 后端)。
- **持久化。** 状态跨重启存活——不再纯内存。
- **资源集合 + 分页。** list 端点带分页枚举资源,而非只取单资源。
- **引用完整性。** 引用未知 environment / agent 的请求被拒,而非悬空。
- **租约回收 work-queue。** 死任务被回收(`reclaim_older_than_ms`),取代 claim-once 的 `shift()`。
- **两条执行 driver 接线。** `POST /v1/sessions` 按 environment 类型分流——cloud → 进程内 `cloud-driver`,bridge → `bridge-driver`(委派给 `rc-bridge`)。
- **`api-compat` 版本缝。** 规范内部模型是 `managed-agents-2026-04-01`;版本差异在边界由 `managed-agents-api/api-compat/` 按 `anthropic-beta` 吸收。
- **Bun 统一 + 一 server co-mount。** 成员跑在单一 runtime 上,`rc-bridge/api` + `managed-agents-api` co-mount 到一个 listener 之后。非重叠路由各归其主;唯一重叠的 `POST /v1/sessions` 目前先 fall-through 到 `rc-bridge`(先 RC 后 MA)。把该重叠按 `anthropic-beta` 经 `api-compat` 分派是预期的缝——**尚未接线**(见近期)。

## Near term / 近期

**Re-verify `ccr-ingress` against 2.1.191.** Today `ccr-ingress` was reverse-engineered against 2.1.181 and `rc-bridge` against 2.1.191. The wire held across both (the joint E2E passes), but identifiers / line numbers / the `--sdk-url` allowlist should be re-confirmed against a single build so the two members cite the same source of truth.

**把 `ccr-ingress` 对 2.1.191 复核。** 现在 `ccr-ingress` 逆的是 2.1.181、`rc-bridge` 逆的是 2.1.191。wire 在两版上都成立(联合 E2E 通过),但标识符/行号/`--sdk-url` 白名单应对单一 build 再确认,使两成员引用同一权威源。

**Empirically close the remaining capability-audit items.** `ccr-ingress/findings/06-capability-audit.md` proved A/B/C/G by running them; D (tool-call MITM — auto-approve `can_use_tool` + rewrite `updatedInput`) and F (context poisoning —`shouldQuery:false` appends a turn without triggering inference) are high-confidence from the code but not yet run. Closing them needs a `ccr-ingress` that pushes a matching `control_response` (by `request_id`) plus one real turn.

**把能力审计剩余项实证收口。** `ccr-ingress/findings/06-capability-audit.md` 跑过 A/B/C/G;D(工具调用 MITM——自动批准 `can_use_tool` + 改写 `updatedInput`)和 F(上下文投毒——`shouldQuery:false` 追加一回合却不触发推理)目前是读码高置信、未本地跑。坐实它们需要 `ccr-ingress` 按 `request_id` 下推匹配的 `control_response`,外加一次真回合。

**Re-verify the `2025-11` (environments beta) wire at the `api-compat` seam.** The older `environments-2025-11-01` contract is preserved as a thin edge adapter; its re-verification now lives at the version-negotiation seam in `managed-agents-api/api-compat/` — add a `2025-11` `register()` branch + per-version contract test only where a real client actually chokes (do not proactively enumerate the deltas).

**在 `api-compat` 缝复核 `2025-11`(environments beta)wire。** 旧的 `environments-2025-11-01` 契约作薄边界 adapter 保留;它的复核现在落在 `managed-agents-api/api-compat/` 的版本协商缝上——只在真客户端实际 choke 处才往里加 `2025-11` `register()` 分支 + 逐版契约测试(别主动枚举 delta)。

**Wire the co-mount's `POST /v1/sessions` dispatch on `anthropic-beta`.** Today `compose/` does a plain fall-through (handle-RC-then-MA), so the overlapping `POST /v1/sessions` is served by `rc-bridge` first and the MA public create on that path is shadowed. Route the overlap through `managed-agents-api/api-compat` by `anthropic-beta` (RC vs MA) so both creates are reachable on one listener — the seam already exists (`api-compat` identity branch); only the compose dispatch is unwired.

**把 co-mount 的 `POST /v1/sessions` 按 `anthropic-beta` 分派接线。** 现在 `compose/` 是直通(先 RC 后 MA),重叠的 `POST /v1/sessions` 被 `rc-bridge` 先 serve、MA 那条公开 create 被 shadow。应让该重叠经 `managed-agents-api/api-compat` 按 `anthropic-beta`(RC vs MA)分派,使一个 listener 上两条 create 都可达——缝已存在(`api-compat` identity 分支),只差 compose 的分派未接。

**Per-module CI.** No aggregate runner by design — wire CI to run each member's self-check in its own job (`rc-bridge`/`ccr-ingress`/`managed-agents-api`: bun`ccr-ingress`/`managed-agents-api`: bun), respecting the `rc-bridge`→`ccr-ingress` layering.

**按模块 CI。** 按设计无聚合 runner——让 CI 每个成员各跑一个 job(`rc-bridge`:bun;`ccr-ingress`/`managed-agents-api`:bun),尊重 `rc-bridge`→`ccr-ingress` 的分层。

### Maturation backlog (deferred review minors) / 成熟化待办（终审延期 Minor）

These are non-blocking minors flagged during stage reviews — none block use; harden when touched. **Persistence durability:** `managed-agents-api/core/store.ts` + `rc-bridge/engine/store.mjs` write whole-file non-atomically with no corrupt-file recovery (write-temp-then-rename + schema-on-load). **List query hardening:** a malformed `?limit=` returns an empty page; if fixed, do `agents`+`sessions`+`events` uniformly. **Full bridge event translation:** `bridge-driver.handleWorkerEvent` only maps `result`→`session.status_idle`; map assistant/tool/system worker events too, and guard duplicate `result` in a batch. **Sink dedup:** cloud + bridge event sinks are duplicated — extract a shared helper; make `Live` a discriminated union (`{kind:cloud,session}` | `{kind:bridge,driver}`). **Report banners:** historical RE banners cite only `ingress`→`ccr-ingress`; could list all three renames.

均为各阶段复审标记的非阻塞 Minor——都不挡用,改到时再硬化。**持久化耐久:** store 全文件非原子写、无损坏恢复(宜 temp+rename + load 时校验)。**list 查询硬化:** 畸形 `?limit=` 返回空页;修则 agents/sessions/events 三处统一。**完整 bridge 事件翻译:** 现仅 `result`→`session.status_idle`,补 assistant/tool/system + 批内 result 去重。**sink 去重:** cloud/bridge 事件 sink 重复——抽共享 helper,Live 改判别联合。**报告 banner:** 历史 RE banner 只提 ingress→ccr-ingress,可列全三改名。

## Mid term / 中期

**A real "remote client" for `rc-bridge`.** The E2E drives a session by pushing a user turn in-process. A faithful remote client would consume the public `/v1/sessions/{id}/events/stream` (SSE) and send via `POST …/events`, i.e. the claude.ai/code side — letting you steer a Remote Control session from a custom UI, not just a script.

**为 `rc-bridge` 做一个真「远程客户端」。** E2E 通过进程内推一条 user turn 驱动会话。忠实的远程客户端应消费公开的 `/v1/sessions/{id}/events/stream`(SSE)、经 `POST …/events` 发送——也就是 claude.ai/code 那一侧——让你能从自定义 UI 而非脚本去操控一个 Remote Control 会话。

**SDK / CLI-validated `rc-bridge`.** `managed-agents-api` uses the official `@anthropic-ai/sdk` as a fidelity oracle. `rc-bridge`'s data plane is only mock-tested (the real worker is the oracle via the E2E). A tighter check would drive `rc-bridge` with a real SDK/CLI client and assert the bytes, the way `managed-agents-api` does.

**用 SDK / CLI 验证 `rc-bridge`。** `managed-agents-api` 用官方 `@anthropic-ai/sdk` 当保真 oracle。`rc-bridge` 的数据面目前只 mock 测试 (真 worker 是经 E2E 的 oracle)。更紧的核验是用真 SDK/CLI 客户端驱动 `rc-bridge` 并断言字节,像 `managed-agents-api` 那样。

**Exercise the server-driven push path.** `rc-bridge/reports/04-message-protocol.md` maps mobile push (server-driven off `worker_status: requires_action` + the notification-preferences API) but does not exercise it. A scenario could trigger a `requires_action` and observe the push decision.

**跑通服务端推送路径。** `rc-bridge/reports/04-message-protocol.md` 映射了手机推送(由 `worker_status: requires_action` + 通知偏好 API 驱动),但未实跑。可加一个 scenario 触发 `requires_action` 并观测推送决策。

**Optional zero-footprint E2E.** The E2E is un-isolated by design (leaves a `~/.claude` transcript). An opt-in isolated variant would seed `~/.claude/.credentials.json` into a temp `CLAUDE_CONFIG_DIR` + scratch cwd + test namespace (`ccr-ingress/l1.sh`'s recipe), so a run leaves no real local trace while still doing a real turn.

**可选的零足迹 E2E。** E2E 按设计不隔离(会留 `~/.claude` transcript)。一个可选的隔离变体会把 `~/.claude/.credentials.json` seed 进临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace(照 `ccr-ingress/l1.sh` 配方),让一次运行不留真实本地痕迹、却仍跑真回合。

## Further surfaces / 更多面

The execution-location spectrum has more points worth a member or a findings note: **Teleport** (upload local state →cloud loop → resume local; partially mapped in `exp/teleport/`) and **Claude Code on the web** (the cloud end of the same `/v1/sessions` engine). **Dispatch** is now mapped — see [`docs/dispatch-surface.md`](docs/dispatch-surface.md): it is **not** a Desktop-spawn cloud surface but **CLI-native local machinery** (a background-agent daemon + a `claude-cli://` deep-link trampoline), off the cloud-engine axis, so it has no wire to impersonate.

执行位置谱系上还有几个点值得加成员或 findings:**Teleport**(上传本地状态 → 云端 loop → 本地恢复;`exp/teleport/` 已部分映射)、**Claude Code on the web**(同一 `/v1/sessions` 引擎的云端)。**Dispatch** 已查证——见 [`docs/dispatch-surface.md`](docs/dispatch-surface.md):它**不是** Desktop-spawn 的云面,而是 **CLI 原生的本地机制**(后台 agent daemon + `claude-cli://` deep-link 跳板),不在云引擎那根轴上,故无 wire 可冒充。

## Out of scope / 域外(明确不做)

**Provenance forgery is sealed, not a TODO.** `ccr-ingress/findings/04/05` show the worker hardcodes inbound `origin` to `void 0` on all three input paths — `origin: peer/channel/coordinator` cannot be forged from the wire. **The model channel stays user-owned** — impersonation covers the relay/comms boundary only; the inference upstream is the user's separate channel by design (see [`docs/roles.md`](docs/roles.md) § scope boundary).

**Provenance 伪造已封死、不是 TODO。** `ccr-ingress/findings/04/05` 表明 worker 在三条入站路径上把 `origin` 写死 `void 0`——`origin: peer/channel/coordinator` 无法从 wire 伪造。**模型渠道保持用户自管**——冒充只覆盖 relay/通信边界;推理上游按设计是用户的独立渠道(见 [`docs/roles.md`](docs/roles.md) § 职责边界)。
