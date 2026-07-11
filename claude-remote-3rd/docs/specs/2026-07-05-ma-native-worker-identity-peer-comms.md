# Spec S5 — Worker identity & peer communication
# 规格 S5 —— worker 身份与 peer 通信

> **⚠️ Identity mechanism SUPERSEDED IN PART (2026-07-11) by [ADR-040 / the transparent-id spec](2026-07-11-ma-transparent-peer-identity.md).** The **token-derived identity** (per-worker Bearer + `worker-tokens.ts` registry) is retired for the worker's own non-secret ma id (`X-MA-Peer-Session`). The **per-tree drive (D1), create-chokepoint depth, and mesh membership** below remain current.

**Status:** **Accepted ✓ implemented** (D2 secret face superseded by ADR-040 2026-07-11; D1 current) (flipped from Draft with [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md); plan [`../plans/2026-07-07-ma-native-s5-plan.md`](../plans/2026-07-07-ma-native-s5-plan.md) rev-2.1; implemented `649d243..e02b4a0`, both keystones proven live with real claude, suite green) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S4 (the `/mcp` face to call back into), S3 (worker loads project `.claude` incl. intercom), S1 (identity env) · **Blocks:** none (top of stack) · **Decision:** [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md) · **Convention:** bilingual, English first.

## 1. Goal / 目标

**One line.** Make a spawned worker a **first-class participant**, not an anonymous mute subprocess: it knows **its own session id and who spawned it**, it can **call back into ma-api's `/mcp` face** (drive siblings, spawn sub-peers, report to its caller), and — because its cwd is the project and it loads that project's `.claude` (S3) — it **auto-joins the intercom mesh** (`list` / `send`), becoming a genuine same-project peer.

**一句话。** 让被 spawn 的 worker 成为**一等参与者**,而非匿名沉默子进程:它知道**自己的 session id 与谁启动了它**,能**回调 ma-api 的 `/mcp` 面**(驱动兄弟、spawn 子 peer、向 caller 汇报),且——因其 cwd 是项目、加载该项目 `.claude`(S3)——**自动加入 intercom mesh**(`list` / `send`),成为真正的同项目 peer。

This closes the gap identified across the whole conversation: rc-bridge/ma-api workers were "藏在项目里被遥控的打工仔,不是同伴". S5 makes them peers.

这闭合了整场对话认定的缺口:rc-bridge/ma-api 的 worker 曾是「藏在项目里被遥控的打工仔,不是同伴」。S5 让它们成为 peer。

## 2. Current state (traced) / 现状(已溯源)

- **Anonymous.** The worker is a `claude … stream-json` stdio child spawned with `env: {...process.env}` only ([`cloud-driver/session.ts:42`](../../managed-agents-api/cloud-driver/session.ts#L42)) — **no injected identity** (no MA session id, no caller, no MA base URL).
- **Mute / can't call back.** It has no tool to reach ma-api or rc-bridge; the only client→worker path is inbound turn injection ([`routes/server.ts:595`](../../managed-agents-api/routes/server.ts#L595)), one-directional driver→driven.
- **Invisible to peers.** rc-bridge workers explicitly **do not register as a neighbors peer** ([`rc-bridge/README.md:63`](../../rc-bridge/README.md#L63)); ma-api cloud workers likewise never join intercom.
- **Native identity exists, unused.** The real cloud spawner sets `CLAUDE_CODE_REMOTE_SESSION_ID` / `_ENVIRONMENT_TYPE` / `CLAUDE_CODE_REMOTE` ([report 05](../../rc-bridge/reports/05-redirect-feasibility.md#L107)) — S1 injects these; S5 makes them meaningful.

## 3. The three enablers / 三个使能件

S5 composes work from S1/S3/S4 plus a small new peer-comms surface:

S5 组合 S1/S3/S4 的成果 + 一小块新的 peer-comms 面:

1. **Identity (from S1 + a bit more).** Inject at spawn: `CLAUDE_CODE_REMOTE_SESSION_ID` (own id), the MA base URL + `/mcp` token, and **who spawned me** (caller/parent session id, if spawned via S4 `spawn_peer`). Optionally surface as `--append-system-prompt` so the model *reasons* about its identity, not just env it must query.
2. **Callback capability (via S4).** Give the worker an MCP client pointed at ma-api `/mcp` (`--mcp-config → http://127.0.0.1:8787/mcp` + token). Now the worker can `send`/`send_and_wait` to sibling sessions, `spawn_peer` sub-peers (recursive multi-agent), and report back to its caller. Bounded by S4's per-worker spawn quota.
3. **Mesh membership (via S3).** Because cwd = the project (S1) and config-mode = inherit (S3), the worker loads the project's `.claude/` — which **includes the intercom plugin** — so it registers as an intercom peer on startup and appears in `list`, reachable by `send`. No new mesh code; it falls out of loading the project config.

## 4. "Who spawned me" & callback semantics / 「谁启动了我」与回调语义

- When a worker is born via S4 `spawn_peer`, the parent's session id is known — inject it as `MA_PARENT_SESSION_ID` (+ system-prompt line). A directly-created session (no parent) gets a null/operator marker — honest, never faked.
- Callback is **pull-and-push capable**: the worker can proactively `send` to its parent or siblings (push) and can be driven (pull) as today. This is the bidirectionality the earlier analysis found missing.
- Intercom membership gives a **second, orthogonal** comms path (native peer `list`/`send`/`status`/`lock`), independent of the `/mcp` engine path. Both coexist (S0 non-goal 4: we join intercom, don't replace it).

## 5. Acceptance criteria / 验收标准

- **A7.** A worker spawned via `spawn_peer` (a) can read its own session id (`CLAUDE_CODE_REMOTE_SESSION_ID`), (b) knows its parent (`MA_PARENT_SESSION_ID`), (c) successfully calls back into ma-api `/mcp` (e.g. `send_and_wait` to a sibling and gets a reply), and (d) appears in the project's intercom `list` and is reachable by peer `send`. (maps S0 A7)
- **A7p.** A worker can `spawn_peer` a sub-peer (recursive), bounded by the **S4 A6q** per-client/per-tree quota — no unbounded fork. (S5 depends on A6q being an S4 acceptance criterion, not just an open question.)
- **A7m.** Intercom membership is a consequence of loading project config (S3 inherit mode), not bespoke code; in `isolated`/`allowlist` mode without the intercom plugin, the worker simply isn't a mesh member (honest, documented).
- **A7h.** "Who spawned me" is honest: parent id when spawned as a peer, null/operator marker otherwise — never a fabricated parent.

## 6. Test strategy / 测试策略

Behavior-first ([[intercom-test-discipline]]): the decisive test is **cross-agent** — spawn peer A in a project via `/mcp`, assert A shows up in a **real intercom `list`** run by an independent session, then have an independent peer `send` A a message and assert A receives it; separately, have A `send_and_wait` a sibling B through `/mcp` and assert the round-trip. The oracle is the *other* participant actually seeing/replying, never A's self-report. `$0` tiers prove identity-env injection + the callback MCP client wiring with fake claude; a gated (`CCM_LIVE`) E2E proves a real worker joining the mesh + a real callback turn. Per [[verifying-authoritative-claims]], don't certify "it's a peer" from the worker's own claim — verify from the mesh's side.

行为优先([[intercom-test-discipline]]):决定性测试是**跨 agent** 的——经 `/mcp` 在项目里 spawn peer A、断言 A 出现在独立会话跑的**真 intercom `list`** 里、再让独立 peer `send` A 一条消息并断言 A 收到;另外让 A 经 `/mcp` `send_and_wait` 兄弟 B、断言往返。oracle 是*另一个*参与者真看到/回复,绝非 A 自证。`$0` tier 用 fake claude 验身份 env 注入 + 回调 MCP client 接线;gated(`CCM_LIVE`)E2E 验真 worker 入 mesh + 真回调回合。按 [[verifying-authoritative-claims]],别凭 worker 自称「我是 peer」认证——从 mesh 一侧核实。

## 7. Open questions (for plan) / 待定(留给 plan)

- Identity delivery: env only, or env + `--append-system-prompt` so the model reasons about identity? Leaning both (env authoritative, prompt for model-awareness).
- Loopback/token for the worker's `/mcp` callback: reuse `MA_MCP_TOKEN` (S4) injected at spawn; rotation/scoping per worker?
- Recursion depth / total-peer cap policy (interacts with S4 quota) — a per-tree budget vs the flat global `maxSessions`.
- Does the worker's intercom identity need a distinguishing tag (e.g. "spawned-peer" vs human session) so operators can tell mesh members apart? (Coordinate with intercom's `status`.)
- Isolated-mode workers (S3 `isolated`/`allowlist`) don't get intercom — is a lightweight `/mcp`-only comms path enough for those, or do we seed a minimal intercom into isolated dirs? (Leaning `/mcp`-only is enough; document it.)

## 8. Living-doc touch on completion / 完成时活文档回写

Update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) + [`rc-bridge/README.md`](../../rc-bridge/README.md) (the "does NOT register as a neighbors peer" note at L63 becomes conditional — workers **can** now join the mesh in inherit mode) + [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) (workers-as-peers). New ADR records the identity-injection + callback + mesh-via-config-inheritance decisions. This is the module that **retires** the old "un-isolated, not-a-peer" framing — archive/annotate any doc that still asserts workers can't be peers.
