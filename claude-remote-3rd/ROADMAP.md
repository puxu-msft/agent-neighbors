# Roadmap / 路线图

Direction for `claude-remote-3rd` beyond the 0.1.0 consolidation. This is a research/learning artifact, so the roadmap is about **deepening coverage and fidelity**, not shipping a product. Items are ordered roughly by value-to-effort.

`claude-remote-3rd` 在 0.1.0 整合之后的方向。这是研究/学习制品,故路线图关于**加深覆盖与保真**,而非交付产品。条目大致按性价比排序。

## Shipped / 已交付

**Form C — MA-backed ACP adapter + permission/custom-tool control plane (2026-06-30)** — the ACP adapter ([`acp-adapter/`](acp-adapter/)) can now drive [`managed-agents-api/`](managed-agents-api/) as its execution backend (`CLAUDE_ACP_BACKEND=managed-agents`), not just the local Agent SDK. This required building the permission/custom-tool control plane that `managed-agents-api` had **descoped in its PoC**: `cloud-driver/session.ts` bridges the raw `claude` `can_use_tool` control wire to `requires_action`/`user.tool_confirmation`, and client-implemented tools to `mcp_set_servers`→`agent.custom_tool_use`/`user.custom_tool_result` (both wires billed-proven by `scenarios/control-wire-gate.mjs` + `custom-tool-wire-gate.mjs`). On the adapter side, a pluggable `Driver` (`acp-adapter/src/driver/`) hosts `LocalSdkDriver` + `ManagedAgentsDriver`; the local-callback vs MA-`requires_action` signature mismatch is reconciled by a shared `ResolvePermission` (reusing `createCanUseTool`, no duplicated mapping; fail-closed on input-rewrite over MA). The full 3-deep stack (editor → ACP → adapter → managed-agents-api → real claude) is verified by [`acp-adapter/scenarios/ma-e2e.mjs`](acp-adapter/scenarios/ma-e2e.mjs) (live run wrote a real file via real claude's Write tool after the gate flowed through every seam). Design: [`acp-adapter/docs/managed-agents-and-acp.md`](acp-adapter/docs/managed-agents-and-acp.md). Remaining seams (non-blocking): editor-MCP-tools→client registry wiring; full loadSession replay over MA; `agent.thinking` text carrier; deny-resume is fake-verified.

**Form C —— MA 后端 ACP adapter + 权限/自定义工具控制平面(2026-06-30)** —— ACP adapter 现可用 `managed-agents-api/` 作执行后端(`CLAUDE_ACP_BACKEND=managed-agents`),不再只有本地 Agent SDK。这要求补齐 `managed-agents-api` 在 PoC 阶段**砍掉的**权限/自定义工具控制平面:`cloud-driver/session.ts` 把原始 claude `can_use_tool` control 线桥成 `requires_action`/`user.tool_confirmation`,客户端工具桥成 `mcp_set_servers`→`agent.custom_tool_use`/`user.custom_tool_result`(两条线均经 `scenarios/*-wire-gate.mjs` 计费实证)。adapter 侧 `Driver`(`acp-adapter/src/driver/`)容 `LocalSdkDriver` + `ManagedAgentsDriver`;本地回调 vs MA `requires_action` 签名差异经共享 `ResolvePermission`(复用 `createCanUseTool`、不复制映射;over MA 改写输入即 fail-closed)调和。三层栈经 [`acp-adapter/scenarios/ma-e2e.mjs`](acp-adapter/scenarios/ma-e2e.mjs) 端到端验证(live 跑通真 claude 的 Write 工具在权限穿过每条缝后真写了文件)。设计见 [`acp-adapter/docs/managed-agents-and-acp.md`](acp-adapter/docs/managed-agents-and-acp.md)。

**Production hardening (2026-06-29, Role-4-preserving)** — decision record [`docs/decisions/2026-06-29-production-hardening.md`](docs/decisions/2026-06-29-production-hardening.md) (ADR-017…020). The stack moved from "preliminary-mature, not production" to **production-hardened** without breaking the impersonator (auth stays no-op; Anthropic-compat shapes + ccr byte-exact selfcheck intact): **observability** — shared structured JSONL logger, per-request correlation id (`x-request-id` + error envelope), `/healthz`·`/readyz`, counters (`ce0084f`); **perimeter** — bind `127.0.0.1` by default (closes the `0.0.0.0`-exposed `/__inject`), body/event-batch/session/SSE limits, crash guards + graceful shutdown that never force-kills the lease-reclaimed worker (`2699480`); **performance** — MA events to a per-session append-only log, dropping the O(n²)-per-session catalog rewrite while keeping synchronous durability (`020f720`).

**生产硬化(2026-06-29,保留 Role-4)** —— 决策记录 [`docs/decisions/2026-06-29-production-hardening.md`](docs/decisions/2026-06-29-production-hardening.md)(ADR-017…020)。整栈从「初步成熟、非生产」走到**生产硬化**、不破替代器(auth 仍 no-op;Anthropic-compat 形状 + ccr 字节级 selfcheck 全保):**可观测**——共享结构化 JSONL 日志、每请求 correlation id(`x-request-id` + 错误信封)、`/healthz`·`/readyz`、计数器(`ce0084f`);**周界**——默认绑 `127.0.0.1`(关掉 `0.0.0.0` 暴露的 `/__inject`)、body/event-batch/会话/SSE 上限、crash guard + 优雅关停(绝不强杀被租约回收的 worker)(`2699480`);**性能**——MA 事件改 per-session append-only 日志,去掉每会话 O(n²) catalog 重写、保同步durability(`020f720`)。

The 2026-06-27 restructure + maturation (decision record: [`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md); spec: [`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md)) closed the backend-breadth gaps that previously lived on this roadmap. Now done:

- **Three-pillar rename.** The members are renamed to match the wire surface each impersonates — `ingress` → `ccr-ingress` (data plane), `control` → `rc-bridge` (RC server), `sessions` → `managed-agents-api` (public Managed Agents `/v1/sessions` backend).
- **Durable persistence.** State survives restart — no longer pure in-memory.
- **Resource collections + pagination.** List endpoints enumerate resources with pagination, not just single-resource fetches.
- **Referential integrity.** Requests citing an unknown environment / agent are rejected instead of dangling.
- **Lease-reclaiming work-queue.** Dead work is reclaimed (`reclaim_older_than_ms`), replacing the claim-once `shift()`.
- **Both execution drivers wired.** `POST /v1/sessions` dispatches by environment type — cloud → in-process `cloud-driver`, bridge → `bridge-driver` (delegates to `rc-bridge`).
- **`api-compat` version seam.** Canonical internal model is `managed-agents-2026-04-01`; version differences are absorbed at the edge by `managed-agents-api/api-compat/`, dispatching on `anthropic-beta`.
- **Bun unification + one-server co-mount.** The members run on a single runtime, and `rc-bridge/api` + `managed-agents-api` co-mount behind one listener. Non-overlapping routes go to their owner; the one overlap, `POST /v1/sessions`, is dispatched on `anthropic-beta` via a registry (`managed-agents-*` → MA, `ccr-byoc-*`/`environments-*` → RC, default RC), so both creates are reachable. Fall-through clones the request so the MA adapter still sees the body after RC drains it.

2026-06-27 的重构 + 成熟化(决策记录:[`docs/decisions/2026-06-27-restructure-and-maturation.md`](docs/decisions/2026-06-27-restructure-and-maturation.md);spec:[`docs/specs/2026-06-27-restructure-and-maturation.md`](docs/specs/2026-06-27-restructure-and-maturation.md))收口了原先挂在本路线图上的后端广度缺口。现已完成:

- **三支柱改名。** 成员按各自冒充的 wire 面改名——`ingress` → `ccr-ingress`(数据面)、`control` → `rc-bridge`(RC server)、`sessions` → `managed-agents-api`(公开 Managed Agents `/v1/sessions` 后端)。
- **持久化。** 状态跨重启存活——不再纯内存。
- **资源集合 + 分页。** list 端点带分页枚举资源,而非只取单资源。
- **引用完整性。** 引用未知 environment / agent 的请求被拒,而非悬空。
- **租约回收 work-queue。** 死任务被回收(`reclaim_older_than_ms`),取代 claim-once 的 `shift()`。
- **两条执行 driver 接线。** `POST /v1/sessions` 按 environment 类型分流——cloud → 进程内 `cloud-driver`,bridge → `bridge-driver`(委派给 `rc-bridge`)。
- **`api-compat` 版本缝。** 规范内部模型是 `managed-agents-2026-04-01`;版本差异在边界由 `managed-agents-api/api-compat/` 按 `anthropic-beta` 吸收。
- **Bun 统一 + 一 server co-mount。** 成员跑在单一 runtime 上,`rc-bridge/api` + `managed-agents-api` co-mount 到一个 listener 之后。非重叠路由各归其主;唯一重叠的 `POST /v1/sessions` 按 `anthropic-beta` 经注册表分派(`managed-agents-*`→MA、`ccr-byoc-*`/`environments-*`→RC、缺省 RC),两条 create 都可达。fall-through 克隆请求,使 RC 排干 body 后 MA 仍能读到。

## Near term / 近期

**Re-verify `ccr-ingress` against 2.1.191.** Today `ccr-ingress` was reverse-engineered against 2.1.181 and `rc-bridge` against 2.1.191. The wire held across both (the joint E2E passes), but identifiers / line numbers / the `--sdk-url` allowlist should be re-confirmed against a single build so the two members cite the same source of truth.

**把 `ccr-ingress` 对 2.1.191 复核。** 现在 `ccr-ingress` 逆的是 2.1.181、`rc-bridge` 逆的是 2.1.191。wire 在两版上都成立(联合 E2E 通过),但标识符/行号/`--sdk-url` 白名单应对单一 build 再确认,使两成员引用同一权威源。

**Empirically close the last capability-audit item.** `ccr-ingress/findings/06` proved A/B/C; D (tool-call MITM) / E (control cmds) / F (context poisoning) are now proven end-to-end in `ccr-ingress/findings/07`. The only residual is **G — full inference MITM** (proven as stub-takeover, not yet run as full model I/O takeover via base-URL). H (provenance forgery) is sealed (out of scope). Closing G needs the data plane to serve `/v1/messages` end to end, not just stub it.

**把能力审计最后一项实证收口。** `ccr-ingress/findings/06` 跑过 A/B/C;D(工具 MITM)/E(控制命令)/F(上下文投毒)已在 `ccr-ingress/findings/07` 端到端坐实。仅剩 **G——完整 inference MITM**(已证 stub 接管,未把经 base-URL 的完整模型 I/O 接管全跑)。H(provenance 伪造)封死(域外)。坐实 G 需数据面端到端 serve `/v1/messages`,而非仅 stub。

**Re-verify the `2025-11` (environments beta) wire at the `api-compat` seam.** The older `environments-2025-11-01` contract is preserved as a thin edge adapter; its re-verification now lives at the version-negotiation seam in `managed-agents-api/api-compat/` — add a `2025-11` `register()` branch + per-version contract test only where a real client actually chokes (do not proactively enumerate the deltas).

**在 `api-compat` 缝复核 `2025-11`(environments beta)wire。** 旧的 `environments-2025-11-01` 契约作薄边界 adapter 保留;它的复核现在落在 `managed-agents-api/api-compat/` 的版本协商缝上——只在真客户端实际 choke 处才往里加 `2025-11` `register()` 分支 + 逐版契约测试(别主动枚举 delta)。

**Wire the co-mount's `POST /v1/sessions` dispatch on `anthropic-beta`.** Done — the overlap routes through a beta registry in `compose/` (`managed-agents-*` → MA, `ccr-byoc-*`/`environments-*` → RC, default RC); both creates are reachable on one listener.

**把 co-mount 的 `POST /v1/sessions` 按 `anthropic-beta` 分派接线。** 已完成——重叠在 `compose/` 经 beta 注册表分派(`managed-agents-*`→MA、`ccr-byoc-*`/`environments-*`→RC、缺省 RC),一个 listener 上两条 create 都可达。

**Per-module CI.** No aggregate runner by design — wire CI to run each member's self-check in its own job (`rc-bridge`/`ccr-ingress`/`managed-agents-api`: bun), respecting the `rc-bridge`→`ccr-ingress` layering.

**按模块 CI。** 按设计无聚合 runner——让 CI 每个成员各跑一个 job(`rc-bridge`:bun;`ccr-ingress`/`managed-agents-api`:bun),尊重 `rc-bridge`→`ccr-ingress` 的分层。

### Maturation backlog (deferred review minors) / 成熟化待办（终审延期 Minor）

These are non-blocking minors flagged during stage reviews — none block use; harden when touched. **Done:** persistence durability (`managed-agents-api/core/store.ts` + `rc-bridge/engine/store.mjs` now write temp-then-rename atomically + set a corrupt file aside on load) and list-query hardening (`agents`/`sessions`/`events` guard malformed `?limit=`/`?page=` to defaults, capped), full bridge event translation (`bridge-driver.handleWorkerEvent` now maps assistant/tool/result via the shared `claudeToMa` oracle + dedups a batch's terminal), and sink dedup (one shared `makeSink` for both drivers), and made `Live` a discriminated union (`{kind:cloud,session}` | `{kind:bridge,driver}`). **Still open:** **Report banners:** historical RE banners cite only `ingress`→`ccr-ingress`; could list all three renames.

均为各阶段复审标记的非阻塞 Minor——都不挡用,改到时再硬化。**已完成:** 持久化耐久(两 store 改 temp+rename 原子写、load 时损坏文件搁置)与 list 查询硬化(agents/sessions/events 畸形 `?limit=`/`?page=` 回落缺省、封顶)、完整 bridge 事件翻译(`bridge-driver.handleWorkerEvent` 现经共享 `claudeToMa` oracle 翻 assistant/tool/result + 批内 terminal 去重)、sink 去重(两 driver 共用一个 `makeSink`)、Live 判别联合(`{kind:cloud,session}`|`{kind:bridge,driver}`)。**仍待:** **报告 banner:** 历史 RE banner 只提 ingress→ccr-ingress,可列全三改名。

## Mid term / 中期

**A real "remote client" for `rc-bridge`.** Done — `managed-agents-api/remote-client/` is a pure-HTTP client (createSession + events-stream SSE + send) that drives a session over the public surface, no in-process coupling. Cloud path proven unbilled (`remote-client/client.test.mjs`); the bridge path has an opt-in real-worker scenario (`scenarios/remote-bridge-e2e.mjs`, `RC_E2E_BILL=1`) that creates + streams + **sends** over HTTP. Bridge **send** over `POST …/events` is now wired: the bridge-driver gains a `send()` that forwards to a composition-injected `sendToWorker` sink (symmetric to the receive `ingestWorkerEvent` path), so a remote client drives a bridge session entirely over the standard events API — no broker-side push.

**为 `rc-bridge` 做一个真「远程客户端」。** 已完成——`managed-agents-api/remote-client/` 是纯 HTTP 客户端(createSession + events-stream SSE + send),经公开面驱动会话、无进程内耦合。cloud 路径不计费验证(`remote-client/client.test.mjs`);bridge 路径有 opt-in 真 worker 场景(`scenarios/remote-bridge-e2e.mjs`,`RC_E2E_BILL=1`)经 HTTP 建+收+**发**。向 bridge worker 经 `POST …/events` 发送现已接通:bridge-driver 加 `send()` 转发到 composition 注入的 `sendToWorker` sink(对称于 receive 的 `ingestWorkerEvent`),远程客户端可经标准 events 面完整驱动 bridge 会话——无 broker 侧 push。

**SDK / CLI-validated `rc-bridge`.** Done (connect-handshake tier) — `rc-bridge/scenarios/cli-validate.mjs` spawns a real `claude` worker against rc-bridge⨝ccr-ingress and injects no turn, so the real CLI connects + speaks the data-plane bytes (SSE-open + GET/PUT `/worker`, observed against `claude-code/2.1.191`) at $0 (no turn → no `/v1/messages`); gated `RC_CLI_VALIDATE=1`. Full-turn fidelity stays the billed joint E2E; deeper byte-by-byte assertion of every frame is future work.

**用 SDK / CLI 验证 `rc-bridge`。** 已完成(连入握手档)——`rc-bridge/scenarios/cli-validate.mjs` spawn 真 `claude` worker 打 rc-bridge⨝ccr-ingress、不注入回合,真 CLI 连入并发出数据面字节(SSE-open + GET/PUT `/worker`,对 `claude-code/2.1.191` 实测)、零计费(无回合→无 `/v1/messages`);gate `RC_CLI_VALIDATE=1`。完整回合保真仍归 billed E2E;逐帧字节断言留作后续。

**Exercise the server-driven push path.** Done — `rc-bridge/api/notifications.mjs` models the push decision (`decidePush(worker_status, prefs)`); the prefs endpoint `GET/PUT /api/claude_code/notification/preferences` + a `PUT /v1/sessions/{id}/worker_status` seam record the decision into `_state`. Scenario `scenarios/push-decision.mjs` (unbilled) sets prefs → raises `requires_action` → asserts the decision (default never pushes). Delivery payload (APNs/FCM) + token registration stay out of scope (mobile/server-side, report 04).

**跑通服务端推送路径。** 已完成——`rc-bridge/api/notifications.mjs` 建模推送决策(`decidePush(worker_status, prefs)`);prefs 端点 `GET/PUT /api/claude_code/notification/preferences` + `PUT /v1/sessions/{id}/worker_status` 缝把决策记入 `_state`。场景 `scenarios/push-decision.mjs`(不计费)设偏好→升 `requires_action`→断言决策(缺省不推)。投递负载(APNs/FCM)+ token 注册仍域外(手机/服务端,报告 04)。

**Optional zero-footprint E2E.** The E2E is un-isolated by design (leaves a `~/.claude` transcript). An opt-in isolated variant would seed `~/.claude/.credentials.json` into a temp `CLAUDE_CONFIG_DIR` + scratch cwd + test namespace (`ccr-ingress/l1.sh`'s recipe), so a run leaves no real local trace while still doing a real turn.

**可选的零足迹 E2E。** E2E 按设计不隔离(会留 `~/.claude` transcript)。一个可选的隔离变体会把 `~/.claude/.credentials.json` seed 进临时 `CLAUDE_CONFIG_DIR` + scratch cwd + 测试 namespace(照 `ccr-ingress/l1.sh` 配方),让一次运行不留真实本地痕迹、却仍跑真回合。

## Further surfaces / 更多面

The execution-location spectrum has more points worth a member or a findings note: **Teleport** (upload local state → cloud loop → resume local) and **Claude Code on the web** (the cloud end of the same `/v1/sessions` engine). **Teleport is not supported** — no member impersonates it and there is no member here (`exp/teleport/` lives outside this tree); it remains an unmapped surface, not a deliverable. **Dispatch** is now mapped — see [`docs/dispatch-surface.md`](docs/dispatch-surface.md): it is **not** a Desktop-spawn cloud surface but **CLI-native local machinery** (a background-agent daemon + a `claude-cli://` deep-link trampoline), off the cloud-engine axis, so it has no wire to impersonate.

执行位置谱系上还有几个点值得加成员或 findings:**Teleport**(上传本地状态 → 云端 loop → 本地恢复)、**Claude Code on the web**(同一 `/v1/sessions` 引擎的云端)。**Teleport 暂不支持**——本树无成员冒充它(`exp/teleport/` 在本树之外),仍属未映射面、非交付物。**Dispatch** 已查证——见 [`docs/dispatch-surface.md`](docs/dispatch-surface.md):它**不是** Desktop-spawn 的云面,而是 **CLI 原生的本地机制**(后台 agent daemon + `claude-cli://` deep-link 跳板),不在云引擎那根轴上,故无 wire 可冒充。

## Out of scope / 域外(明确不做)

**Provenance forgery is sealed, not a TODO.** `ccr-ingress/findings/04/05` show the worker hardcodes inbound `origin` to `void 0` on all three input paths — `origin: peer/channel/coordinator` cannot be forged from the wire. **The model channel stays user-owned** — impersonation covers the relay/comms boundary only; the inference upstream is the user's separate channel by design (see [`docs/roles.md`](docs/roles.md) § scope boundary).

**Provenance 伪造已封死、不是 TODO。** `ccr-ingress/findings/04/05` 表明 worker 在三条入站路径上把 `origin` 写死 `void 0`——`origin: peer/channel/coordinator` 无法从 wire 伪造。**模型渠道保持用户自管**——冒充只覆盖 relay/通信边界;推理上游按设计是用户的独立渠道(见 [`docs/roles.md`](docs/roles.md) § 职责边界)。
