# Spec — Transparent peer identity: retire the /mcp secret face, pass through the real traceable ma session id
# 规格 —— 透传对等身份：拆除 `/mcp` 机密面，透传真实可追踪的 ma session id

**Status:** **Draft** (awaiting user review → plan) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Supersedes:** the SECRET-FACE portion of [S5 spec](2026-07-05-ma-native-worker-identity-peer-comms.md) / [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md) (its **D2 machine-secret posture** + the `mcp/worker-tokens.ts` registry) — **preserves ADR-039's D1 per-tree drive model unchanged** · **Depends on:** S5 shipped (`649d243..e02b4a0`), S1 identity env, S3 config→intercom, S4 `/mcp` face · **Decision:** a new ADR (to be written on approval) supersedes ADR-039 §D2 · **Convention:** bilingual, English first.

This spec turns S5's worker identity from a **token-derived unforgeable secret** (a per-worker ≥256-bit crypto-random Bearer resolved server-side through an in-memory registry) into a **transparent, non-secret, real identifier** — the worker's own ma `session_<ULID>` id, passed through on every `/mcp` callback and resolved against the server's already-authoritative `ma:runtime` state. It is the ma-api instalment of the direction the [ADR-039 user memo (2026-07-11)](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md#L37) recorded and the codex-subagent relay ([codex-active-messaging spec §2.3](../spec/2026-07-10-codex-active-messaging.md)) already validated: on a same-uid / loopback boundary with **no threat model**, a per-worker crypto-random token + mint/resolve/revoke registry pays a complexity tax for no matching security value; pass through the real id instead.

本规格把 S5 的 worker 身份从 **token 派生的不可伪造 secret**（per-worker ≥256-bit 密码学随机 Bearer，经内存注册表服务端解析）转为**透明、非机密、真实的标识符**——worker 自己的 ma `session_<ULID>` id，每次 `/mcp` 回调透传、对服务端本已权威的 `ma:runtime` 状态解析。它是 [ADR-039 用户备忘（2026-07-11）](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md#L37)所记方向的 ma-api 落地，也是 codex-subagent relay（[codex-active-messaging spec §2.3](../spec/2026-07-10-codex-active-messaging.md)）已验证的范式：在无威胁模型的同-uid / loopback 边界上，per-worker 随机 token + mint/resolve/revoke 注册表付了复杂度税却无对应安全价值；改透传真实 id。

---

## 1. Goal / 目标

**One line.** Delete the ma-api `/mcp` **secret face** (the `mcp/worker-tokens.ts` registry, the `randomBytes(32)` Bearer, the Role-4 "never log / never persist" secret hygiene, the F6 reawaken re-mint + terminal revoke) and replace worker identity with the worker's **own real ma session id, carried in a dedicated non-secret `X-MA-Peer-Session` header** and resolved against the server's authoritative `ma:runtime`. Preserve the S5 capability *mechanisms* (per-tree drive D1, tree isolation, reap respec, quota) — but note honestly that two of them (depth ceiling, cross-tree isolation) now take **caller-selected inputs** because the credential (the sid) is enumerable, so their enforcement changes (§3.3, §3.4). The hard fork/DoS bound survives via **quota** (keyed on the transport connection, not the presented id — unforgeable). Audit's identity is now the wire credential itself (one less indirection); its *forgeability* is stated plainly in §3.5.

**一句话。** 删除 ma-api `/mcp` **机密面**（`mcp/worker-tokens.ts` 注册表、`randomBytes(32)` Bearer、Role-4「绝不 log / 绝不持久化」机密卫生、F6 reawaken 重铸 + terminal revoke），改用 worker **自己的真实 ma session id、承载于独立非机密头 `X-MA-Peer-Session`**、对服务端权威 `ma:runtime` 解析。保留 S5 能力**机制**（per-tree 驱动 D1、tree 隔离、reap 重构、quota）——但诚实标注：其中两项（depth 天花板、cross-tree 隔离）现在吃**调用方选定的输入**（凭证 sid 可枚举），强制方式因此改变（§3.3、§3.4）。硬 fork/DoS 界由 **quota** 兜住（按传输连接计、非按出示 id、不可伪造）。审计的身份现在就是 wire 凭证本身（少一层间接）；其**可伪造性**在 §3.5 明写。

**Why now.** The user finds the secret face objectionable in this project: it manages a secret (mint/rotate/revoke lifecycle, "never log", "never persist to metadata") on a boundary that has **no threat model** — S0 §6 non-goal 3 + ADR-039 D2 already concede the token's confidentiality does NOT hold against a co-resident same-uid worker. A secret that protects nothing is pure tax.

**为何现在。** 用户在本项目中反感机密面：它在一个**无威胁模型**的边界上管理 secret（mint/rotate/revoke 生命周期、「绝不 log」、「绝不入 metadata」）——S0 §6 non-goal 3 + ADR-039 D2 已自认 token 机密性**不防同-uid 共驻 worker**。保护不了任何东西的 secret 是纯税。

## 2. Current state (traced) / 现状（已溯源）

- **The registry.** [`mcp/worker-tokens.ts`](../../managed-agents-api/mcp/worker-tokens.ts) — `mint(sessionId, depth, treeId) → randomBytes(32).base64url` token, `resolve(token) → {sessionId, depth, treeId}` via a `byToken` Map, `revoke(sessionId)` via a `tokenBySession` index. In-memory only.
- **Resolution.** [`resolveCaller(req, registry)`](../../managed-agents-api/mcp/auth.ts#L112) reads `Authorization: Bearer`, looks it up in the registry → worker identity, else operator. Decoupled from the access gate `mcpAuthGuard`.
- **Injection.** A callback-capable spawn mints a token → injected as `MA_MCP_WORKER_TOKEN` env ([`routes/server.ts:986`](../../managed-agents-api/routes/server.ts#L986)); the [`ma-peers` MCP config](../../managed-agents-api/core/mcp-config.ts#L37) interpolates `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}`.
- **Lifecycle.** F6 reawaken **re-mints** a fresh token for the same session ([`routes/server.ts:799`](../../managed-agents-api/routes/server.ts#L799)); terminal **revokes** it. Role-4: the token NEVER lands in `metadata`, NEVER logged, `AuthInfo.token=""`.
- **The authoritative source ALREADY EXISTS.** `treeIdOf(sid)` already reads `tree_id` from the session's persisted `ma:runtime` ([`routes/server.ts:333`](../../managed-agents-api/routes/server.ts#L333)); `depth`/`tree_id`/`parent` already persist there ([`core/runtime.ts`](../../managed-agents-api/core/runtime.ts)). **The token registry is a redundant in-memory copy of state the store already owns.**
- **The real id is ALREADY non-secret and ALREADY exposed to the worker.** `session_<ULID>` (monotonic [`core/ids.ts:23`](../../managed-agents-api/core/ids.ts#L23)) rides `/v1` wire, persists in `ma:runtime`, and is told to the worker verbatim in its identity system-prompt line ("You are managed-agents session ${id}", [`routes/server.ts:711`](../../managed-agents-api/routes/server.ts#L711)).
- **A latent access-gate defect.** When `MA_MCP_TOKEN` (the operator access gate) IS set, [`mcpAuthGuard`](../../managed-agents-api/mcp/auth.ts#L85) requires EVERY request's `Authorization: Bearer` to equal the shared token — but a callback worker presents its OWN per-worker token (≠ shared) on that same header → it would be **401'd**. Only masked today because loopback defaults never set the gate. Decoupling identity onto a separate header fixes this.

## 3. Design / 设计

### 3.1 Identity resolution: registry lookup → authoritative-runtime lookup / 身份解析：注册表查询 → 权威 runtime 查询

- The worker presents its **own real ma session id** in a dedicated header `X-MA-Peer-Session: session_<ULID>` on every `/mcp` callback.
- Resolution moves off the token registry onto the server's authoritative runtime. **Layering (MAJOR-3):** `mcp/auth.ts` must NOT import the store — the `mcp/` layer today reads persisted runtime only through an injected ctx seam (mirror the existing `treeIdOf`, [`mcp/tools.ts:76`](../../managed-agents-api/mcp/tools.ts#L76) wired at [`routes/server.ts:333`](../../managed-agents-api/routes/server.ts#L333)). So add a ctx seam `runtimeOf(id) → { depth, tree_id, status } | undefined` (built in `buildMcpFace`) and change `resolveCaller(req, registry)` → `resolveCaller(req, runtimeOf)`. The [`mcp/server.ts:307`](../../managed-agents-api/mcp/server.ts#L307) call site + `handleMcpRequest`/`buildMcpFace` wiring swap the `workerTokens` arg for this seam.
- **Resolution predicate (now with a status gate — MAJOR-4):** read `X-MA-Peer-Session` → `runtimeOf(id)` → resolve to `{kind:"worker", sessionId, depth, treeId}` **only if** the session is callback-capable, carries a `tree_id`, **AND its status is neither `terminated` nor `archived`**. Header absent / unknown id / non-callback / **terminated/archived** → `{kind:"operator"}` (uniform, no existence oracle). The status gate **rebuilds the terminal-revoke semantics** the token scheme had (`onSessionTerminal → revoke`): a dead sid stops resolving as a live worker, so §3.1's three buckets stay self-consistent and MAJOR-4 is closed rather than silently accepted.
- **`depth` and `tree_id` are derived by the server from ITS OWN authoritative `ma:runtime`** — but of **the id the caller chose to present**. That is the crux of §3.3: the server authority pins *what a given sid means*, NOT *which sid the caller presents*. Identity is STILL never derived from the transport `mcp-session-id`.
- **Single-replica parity (MINOR-9):** `runtimeOf` reads the in-process store (`store.getSession`), NOT redis — so cross-replica callback resolution fails exactly as the in-process token registry did. This is **parity, not a regression**; the word "authoritative" here means "the server's own runtime state", not "redis-durable multi-replica". Stated so no one reads a new multi-replica routing capability into transparent-id.

worker 每次 `/mcp` 回调在独立头 `X-MA-Peer-Session: session_<ULID>` 出示**自己的真实 ma session id**。解析从 token 注册表移到服务端权威 runtime。**分层（MAJOR-3）**：`mcp/auth.ts` 绝不 import store——照现有 `treeIdOf` 模式加 ctx 接缝 `runtimeOf(id) → {depth, tree_id, status}`（`buildMcpFace` wire），`resolveCaller(req, registry)` 改 `resolveCaller(req, runtimeOf)`。**解析谓词（加 status 门——MAJOR-4）**：读头 → `runtimeOf(id)` → **仅当** callback-capable、带 `tree_id`、**且 status 非 `terminated`/`archived`** 才解析为 worker；否则 → operator（统一、无存在性 oracle）。status 门**重建了 token 方案的 terminal-revoke 语义**（终止即作废该 sid 的 worker 能力），使三桶自洽、MAJOR-4 被真正关闭而非默默接受。**depth/tree_id 由服务端从自己权威的 `ma:runtime` 派生**——但派生的是**调用方选择出示的那个 id**。这正是 §3.3 的要害：服务端权威钉死*某 sid 意味着什么*，而非*调用方出示哪个 sid*。身份仍绝不从 `mcp-session-id` 派生。**单副本 parity（MINOR-9）**：`runtimeOf` 读进程内 store、非 redis，跨副本回调解析与旧 registry 同样失败——是 parity 非回归；此处「权威」指「服务端自己的 runtime 状态」，非「redis 持久多副本」。

### 3.2 Wire decoupling: two headers + loopback-callback gate exemption / wire 解耦：两头 + loopback 回调免 gate 票

- `Authorization: Bearer <MA_MCP_TOKEN?>` — **only** the operator access gate. `X-MA-Peer-Session` — **only** identity. Orthogonal.
- **Fixes the latent 401 (§2), AND closes the gate-credential leak surface (m4).** The naive fix (make a gated-backend worker also carry `Authorization: Bearer ${MA_MCP_TOKEN}`) would force every callback worker to hold the shared admin gate token — and on the **only boundary with a real threat model (non-loopback)**, a compromised same-uid worker leaking that token → remote gate bypass. Instead, per the user's call: the callback ALWAYS goes loopback (`MA_MCP_URL` is always `127.0.0.1`, [`routes/server.ts:210`](../../managed-agents-api/routes/server.ts#L210)), so **exempt loopback-origin callbacks from the gate** — a `/mcp` request whose source is loopback passes the gate WITHOUT presenting `MA_MCP_TOKEN`. The gate then only judges non-loopback requests (its actual purpose per F12b). A callback worker therefore **never needs the shared gate token at all**, and the leak surface disappears.
- The [`ma-peers` MCP config](../../managed-agents-api/core/mcp-config.ts#L37) changes: `headers: { "X-MA-Peer-Session": "${MA_MCP_SESSION}" }` — no `Authorization` at all (loopback-exempt). Injected env `MA_MCP_SESSION` = the worker's own ma id (was `MA_MCP_WORKER_TOKEN` = a random token).
- **Loopback-source detection** must be robust (not spoofable via a forged `Host`/`Origin`/`X-Forwarded-For`): judge the actual transport peer address, not a header. The plan pins exactly how (Bun server's connection remote address), and §5 adds a test that a non-loopback request still needs the token.

### 3.3 Identity is a CAPABILITY, deliberately (the honest posture) / 身份即能力，刻意为之（诚实姿态）

Holding a valid ma session id **is** the capability to act as that session (drive its tree per D1). This is intentional — the user's explicit call: "能拿到 uuid 就可以用，这甚至可以是 feature". It enables e.g. a cooperating party to co-drive a tree by sharing its id. Because the credential is now the **enumerable** sid (a worker's own `list_sessions` returns every sid in its tree, [`mcp/tools.ts:176`](../../managed-agents-api/mcp/tools.ts#L176)), the full give-up list — all rooted in "the caller freely chooses which sid to present" — is (NOTHING hidden):

持有一个有效 ma session id **即**以该 session 身份行动的能力（按 D1 驱动其树）。这是刻意的——用户明确表态「能拿到 uuid 就可以用，这甚至可以是 feature」。因为凭证现在是**可枚举的** sid（worker 自己的 `list_sessions` 返回整棵树的每个 sid），完整的放弃清单——全部同根于「调用方自由选择出示哪个 sid」——如下（无隐藏）：

- **What the server authority still pins, and what it does NOT.** The server derives `depth`/`tree_id` from its own `ma:runtime` — but of the **presented** id. So presenting an id pins *that id's* depth/tree, and the caller chooses the id. What survives: the caller **cannot fabricate a value out of thin air** (an unknown id → operator), cannot cross into a tree whose sid it doesn't know, and — the load-bearing bound — **cannot exceed the fork/DoS ceiling**, because that is `quota`, keyed on the **transport connection** (`reserve(mcpSid)`, [`mcp/tools.ts:265`](../../managed-agents-api/mcp/tools.ts#L265)) and unaffected by which sid is presented (code-verified: unforgeable by id-presentation).
- **GIVE-UP 1 — the depth ceiling is bypassable by any callback worker (reopens ADR-039 F1's depth bypass).** A worker near `MA_MCP_MAX_DEPTH` can `list_sessions` its own tree, obtain the operator-rooted **depth-0** sid (the root shares the tree's `tree_id`), present it in `X-MA-Peer-Session` → `resolveCaller` yields `{depth:0}` → `depthCheck(0, max)` passes → it spawns a depth-1 child in the same tree, ad infinitum. The token scheme resisted this only because `SessionObj` never carried the token ([`worker-tokens.ts`](../../managed-agents-api/mcp/worker-tokens.ts)) — the credential was **un-enumerable**. **User decision (accepted):** the depth ceiling degrades to "limits benign recursion, not a malicious worker"; the real fork/DoS bound is `quota` (independent, connection-keyed, un-bypassable this way). Depth stays enforced as-is (still bounds the benign case) but is documented as non-authoritative against a caller that presents a shallower sid. (Rejected alternatives: per-connection high-water depth enforcement, and demoting depth to record-only — see §8.)
- **GIVE-UP 2 — attribution (audit `caller`/`parent`) is forgeable to any known sid.** Since the caller picks the presented sid, a worker W presenting A's sid has its tool calls audited as `caller=A` and its spawned peers recorded `parent=A` ([`routes/server.ts:985`](../../managed-agents-api/routes/server.ts#L985), [`mcp/server.ts:362`](../../managed-agents-api/mcp/server.ts#L362)). The token scheme's unforgeable attribution (ADR-039's "load-bearing security core") is **given up**: audit records the *claimed* identity, not a non-repudiable one. §3.5 states this in the observability section rather than overselling traceability.
- **GIVE-UP 3 — cross-tree entry via a known sid.** A fully-compromised, bypassPermissions, mesh-member worker B that learns *another tree's* sid (sids flow freely in the intercom mesh) can `curl` loopback `/mcp` presenting it → enter that tree. Accepted: (a) requires an already-compromised same-uid worker, squarely inside D2's conceded non-goal (uid isolation); (b) the token scheme's resistance was **incidental and itself incomplete** — a same-uid process can `/proc/<pid>/environ`-exfil the token anyway. D2 only promised "server-isolates trees + bounds a remote token-less caller + bounds recursion", NOT "isolates co-resident workers". Transparent-id is **no weaker than D2's stated guarantee**; it drops unpromised, incomplete incidental protection.
- **The real requirement this routes to the future.** Genuinely resisting a fully-compromised same-uid worker (depth abuse, cross-tree, forged attribution) is the domain of **mTLS / separate uid / true isolation** — retained on the roadmap (§7) as the correct tool under a real (cross-uid / multi-tenant) threat model, and the intended activation of the §3.6 no-op authz seam.

### 3.4 Deletion vs preservation / 删除面 vs 保留面

**Deleted (the secret face — one indivisible thing):**
- `mcp/worker-tokens.ts` in full (the registry, `randomBytes`, both Maps).
- Role-4 secret hygiene: the "token never in metadata / never logged / `AuthInfo.token=""`" rules and their assertions.
- F6 reawaken re-mint: a real id is inherently stable across reawaken (id unchanged, `ma:runtime` persisted) and needs no re-mint.
- The `randomBytes` token *value*. **BUT NOT** the terminal-revoke *semantics*: the token scheme's `onSessionTerminal → revoke` did two jobs — free a token (dead weight now) AND **stop a dead sid from resolving as a live worker**. The second job is real and is **preserved** by §3.1's status gate (`terminated`/`archived` → operator), not dropped. (This corrects the earlier draft's "terminal has no token to revoke" — MAJOR-4/M1.)
- `MA_MCP_SPAWN_DEPTH` env — already vestigial (written at [`cloud-driver/session.ts:141`](../../managed-agents-api/cloud-driver/session.ts#L141) + reawaken re-inject, **never read back**; depth is always server-derived from identity), and doubly moot under transparent-id. Removed (NIT/N1).

**Preserved — mechanism unchanged, but note the input source:**
- D1 per-tree drive; [`ownership.ts`](../../managed-agents-api/mcp/ownership.ts) dual `operator-conn`/`worker-tree`; F7 reap respec; quota (global + per-conn) — the **un-bypassable** fork bound; mesh membership via S3 inheritance. These are genuinely unchanged.
- **depth ceiling + cross-tree isolation — enforcement *mechanism* unchanged (`depthCheck`; server `tree_id` mismatch → 404), but the enforced *input* (depth/tree of the presented sid) is now caller-selected** (§3.3 GIVE-UP 1 & 3). Listed here honestly qualified, NOT as "unchanged semantics".

### 3.5 Observability: what actually changes (and what does NOT) / 观测：真实变化（与不变）

Honest scoping (corrects the earlier draft's oversell — m1/M2):

- **Already true today, NOT a new gain.** The audit seam ([`routes/server.ts:362`](../../managed-agents-api/routes/server.ts#L362)) already logs the **real** `caller.sessionId`; `parent` is already the real sid ([`routes/server.ts:985`](../../managed-agents-api/routes/server.ts#L985)); the identity tuple `{sessionId, depth, treeId}` was **always non-secret and always logged**. Only the token *value* was secret + never logged. So "identity is now real/loggable" is FALSE as a new benefit — it always was.
- **The one real change.** The wire credential itself is now the sid (one less `token → sid` indirection); the wire-presented id == the audit line's id == the persisted `ma:runtime` id. Minor plumbing simplification, not a traceability leap.
- **A real REGRESSION to disclose (M2).** Attribution is now **forgeable**: the audit `caller`/`parent` is the *presented* sid, and the caller may present any known sid (§3.3 GIVE-UP 2). The token scheme's attribution was unforgeable; transparent-id's is not. Audit is a record of *claimed* identity, non-repudiation is given up. Stated here, not buried.
- Spawn-chain audit MAY still be enriched to a structured `{ parent_session, child_session, tree_id, depth }` line — useful for benign forensics — but its trust level is "claimed, forgeable", per above.
- `MA_MCP_AUDIT` toggle unchanged.

### 3.6 Reserved additional-authorization seam (currently NO-OP) / 预留的额外授权 seam（当前 no-op）

At the user's request, reserve a **wire-stable extension point for future additional authorization** so that activating it later needs **zero client change**. This is NOT the retired secret face and NOT a capability check today — it is an explicitly-labeled seam, parsed-but-ignored.

应用户要求，预留一个 **wire-stable 的未来额外授权扩展点**，使未来激活它**客户端零改动**。它**不是**已拆除的机密面、**当前不做任何鉴权判定**——是一个明写标注的 seam，parsed-but-ignored。

- **Wire:** a dedicated header `X-MA-Peer-Authz` (name TBD-in-plan; distinct from both the `Authorization` access gate and the `X-MA-Peer-Session` identity). The [`ma-peers` config](../../managed-agents-api/core/mcp-config.ts) MAY carry it as an empty/placeholder value now, so the callback wire shape is future-proof.
- **Semantics TODAY (no-op):** the guard reads it and **ignores it entirely** — it affects NO access decision, NO identity resolution, NO drive scope. Absent, empty, or any value → identical outcome. A single documented seam function (e.g. `checkAdditionalAuthz(req): "pass"` — always pass) is the ONE place a future policy plugs in.
- **Anti-dead-code discipline:** the seam must be **honestly minimal** — one always-pass function + one header read, both commented "reserved for future additional authorization (e.g. mTLS-bound claims, capability attenuation, delegation tokens); currently no-op". It must NOT reintroduce any registry, secret, mint/revoke lifecycle, or secret-hygiene rule. If the plan finds even this thin seam would be dead weight vs. a pure doc reservation of the header name, it surfaces that to the user rather than silently choosing.
- **Roadmap tie (§7):** this is the intended mount point for the future mTLS / uid-isolation / real-threat-model authorization layer — the real requirement transparent-id routes forward.

## 4. Non-goals / 非目标

- **Not** implementing mTLS / separate-uid / true isolation now (roadmap §7 — retained, not cut).
- **Not** touching D1 per-tree drive *mechanism*, quota, reap, or mesh join (depth/cross-tree enforcement mechanism also unchanged, but their inputs are caller-selected — §3.3/§3.4).
- **Not** changing the `/v1` HTTP wire (a `/v1` create stays operator, omits identity).

## 4a. Bridge is a CROSS-REPO contract, not "swap env+header" (BLOCKER-1/2) / bridge 是跨仓契约

The earlier draft wrongly scoped bridge as "just swap env+header". Bridge worker identity is a **4-hop chain across three components**, each hop touching `workerToken`, and gated by a cross-component drift-guard test. All must change together:

1. `managed-agents-api/bridge-driver/index.ts:19,22` — `BridgeWorkIdentity.workerToken`.
2. `managed-agents-api/routes/server.ts:1089-1099` — bridge branch assembles `identity = { workerToken, mcpUrl, parent, treeId, depth, …, mcpConfig }` into the work item (the `mcpConfig` is `buildMcpConfig`'s output carrying the callback header).
3. `rc-bridge/engine/work.mjs:12` — `IDENTITY_FIELDS` array (contains `'workerToken'`) — **asserted equal by the drift guard** `test/bridge-peer.test.ts:163` (`identityKeys === [...IDENTITY_FIELDS].sort()`). ma-api's payload keys and rc-bridge's `IDENTITY_FIELDS` **must be renamed in one batch**, drift guard re-pinned.
4. `rc-bridge/broker/orchestrator.mjs:49,51,56` — destructures `workerToken`, builds `identity = { remoteSessionId, mcpUrl, workerToken, parent, spawnDepth }`, writes the callback header into the scratch mcp-config.
5. `ccr-ingress/src/spawn.mjs:47,74,77` — `env.MA_MCP_WORKER_TOKEN = workerToken`.

**BLOCKER-2 — the bridge peer predicate loses its signal.** `rc-bridge/broker/orchestrator.mjs:51` decides callback-capability solely by `const isPeer = workerToken !== undefined`. Under transparent-id the sid is present on **every** work item (even a bare `/v1` bridge item, `work.mjs:19`), so `isPeer` collapses. **Fix:** carry an explicit peer flag that a bare item omits — reuse the existing `callbackCapable:true` trusted flag through the identity payload (NOT the presence of the sid) as the peer discriminator. The plan pins the exact field; §5 re-pins the drift guard and a bare-item-is-not-peer test.

**Bridge uses the ma id (`sessionId`) as the transparent identity** — it already holds the tree_id and already flows to the bridge worker as `remoteSessionId → CLAUDE_CODE_REMOTE_SESSION_ID` (`ccr-ingress/src/spawn.mjs:75`), so no new data source; resolution needs only tree_id/depth (not the later-reconciled `claude_session_id`). No fresh-spawn race: `store.putSession` (with `ma:runtime.tree_id`) precedes both cloud spawn and bridge `driver.start` (verified) — the runtime is in place before any callback.

## 5. Testing strategy / 测试策略

**ma-api (delete/rewrite/update):**
- **Delete** `mcp-worker-tokens.test.ts`.
- **Rewrite** `mcp-resolve-caller.test.ts` (header + `runtimeOf` seam; unknown/absent/**terminated** id → operator), `mcp-auth.test.ts` (orthogonal headers + **loopback-exempt gate**; regression: a **non-loopback** request still needs the token; a loopback callback needs none), `session.test.ts:225-304` (the F3 weld `callbackCapable ⟹ workerToken && mcpUrl` → `⟹ maPeerSession && mcpUrl`, both throw tests + env assertion), `mcp-config.test.ts:87`.
- **Update** (grep-verified affected, earlier draft missed most): `mcp-audit.test.ts:70,162` (no token asserted — now trivially true, keep the non-secret projection assert), `mcp-depth.test.ts:111`, `mcp-identity-thread.test.ts`, `mcp-identity.live.test.ts`, `mcp-cross-tree-isolation.test.ts:154`, `mcp-archive.e2e.test.ts:119`, `s5-list-sessions-fullset.test.ts:81`, `s5-callback-injection`, `s5-callback-xagent`, `s5-ownership`, `bridge-peer.test.ts` (incl. IDENTITY_FIELDS drift guard `:163`), `reawaken.test.ts`; fixtures `fake-claude-argv-env.mjs:24`, `fake-claude-env.mjs:24`, `fake-claude-resume-miss-argv-env.mjs:31` (echo new env name).
- **Add** a white-box oracle test proving the honest posture, NOT a false invariant: (a) presenting a **shallower** sid resets derived depth (GIVE-UP 1 demonstrated, and that **quota still caps** the fork); (b) terminated sid → operator (status gate); (c) a non-loopback request without the token → 401.
- **Live E2E** (real `claude`): `s5-callback-xagent.live`, `bridge-peer-callback.live`, `reawaken.live`, `s5-meshjoin.live`, `skills-bridge.live` — a real worker calls back with the transparent id; **and a billed probe that the custom header `X-MA-Peer-Session: ${MA_MCP_SESSION}` actually interpolates + arrives** (MINOR-10 — only `Authorization` `${VAR}` was ever probed; do not assume header-name-independence).

**rc-bridge (its own suite — earlier draft omitted entirely):** `engine/work.test.mjs:11-30`, `broker/orchestrator.test.mjs:23,33,66,106,139` (asserts `Authorization: Bearer ${MA_MCP_WORKER_TOKEN}` + `env.MA_MCP_WORKER_TOKEN`), `api/control-plane.test.mjs:52,75,80`, `test-selfcheck.mjs:21,44`.

**ccr-ingress (its own suite — earlier draft omitted entirely):** `src/spawn.test.mjs:32,42,51` (`env.MA_MCP_WORKER_TOKEN`).

**Non-vacuous discipline:** every regression/fix test shown to fail without the fix (revert-red / restore-green); wire/format correctness judged by an independent oracle, not self-consistent encode↔decode.

## 6. Doc governance / 文档治理

- **New ADR** in `docs/decisions/` records this decision + the two user rulings (B1 depth-bypass accepted → quota bound; m4 loopback-exempt gate), cites the ADR-039 memo, **supersedes ADR-039 §D2's secret-face posture while explicitly preserving D1**. Annotate ADR-039 with a superseded-in-part pointer (notate the machine-secret paragraphs, do NOT delete — `dont-lose-history`).
- **Also annotate** ADR-041 ([`docs/decisions/2026-07-08-ma-native-b-rc-bridge-peer.md`](../decisions/2026-07-08-ma-native-b-rc-bridge-peer.md)) + the bridge spec ([`2026-07-08-ma-native-b-rc-bridge-peer.md`](2026-07-08-ma-native-b-rc-bridge-peer.md)) — they narrate bridge's token-derived identity and need superseded-in-part notes (the *concept* rewrite, not just string swaps).
- **Update** the S5 spec status + `ARCHITECTURE` identity section; rewrite the "token-derived identity" narrative + env table in `managed-agents-api/README.md:59,73,75,101`, and check `rc-bridge/README.md` / `ccr-ingress/README.md`. Historical plan/kickoff docs: annotate only (`dont-lose-history`), don't rewrite.

## 7. Roadmap retained (NOT cut) / 保留的路线图（未砍）

**mTLS / separate-uid / true isolation** stays an open roadmap item: the correct mechanism to resist a fully-compromised same-uid worker under a real cross-uid / multi-tenant threat model. This spec deliberately does NOT implement it and deliberately does NOT let its absence block the secret-face removal — the two are orthogonal (a secret on a same-uid boundary never delivered uid isolation anyway). When a real threat model arrives, that layer is where cross-tenant identity integrity belongs.

**mTLS / 独立 uid / 真隔离**保留为开放路线图项：在真实跨-uid / 多租户威胁模型下抵抗完全失陷同-uid worker 的正确机制。本规格刻意不实现它、也刻意不让它的缺席阻挡机密面移除——二者正交（同-uid 边界上的 secret 本就从未交付 uid 隔离）。真威胁模型到来时，跨租户身份完整性归属那一层，也是 §3.6 no-op seam 的预期激活点。

## 8. Rejected alternatives + review decisions (record-not-adopted) / 未采纳方案与复审裁定

Two adversarial reviews (security + feasibility) gated this spec. Findings adopted are folded above; the not-adopted alternatives and the user's rulings are recorded here.

两轮对抗复审（安全 + 可行性）门控本规格。已采纳发现折入上文；未采纳的替代方案与用户裁定记录于此。

- **B1 depth-bypass — REJECTED: per-connection high-water depth enforcement.** Would make the ceiling truly enforced (track a connection's deepest-ever depth, derive from that not the presented id), but conflicts with the pure-transparent-id paradigm and adds per-connection state. **User ruling: accept the bypass; quota (connection-keyed, un-bypassable) is the real fork/DoS bound.** Depth stays enforced for the benign case, documented non-authoritative against a malicious caller.
- **B1 — REJECTED: demote depth to record-only.** More honest but loses benign recursion limiting. Not chosen; depth stays enforced-but-non-authoritative.
- **m4 gate-credential leak — REJECTED: give every gated worker the shared admin token.** The naive 401 fix; rejected because it puts an admin credential in every worker on the only real-threat boundary. **User ruling: loopback-callback gate exemption** (§3.2) — the worker never holds the gate token.
- **Adopted from review, not originally in the draft:** the `runtimeOf` ctx seam (MAJOR-3, layering), the status gate rebuilding terminal-revoke (MAJOR-4), the full bridge cross-repo scope + peer-flag (BLOCKER-1/2), the honest give-up list (B1/M1/M2), the corrected observability framing (m1/M2), custom-header `${VAR}` live probe (MINOR-10), single-replica parity note (MINOR-9), `MA_MCP_SPAWN_DEPTH` removal (N1), and the broken-link fix (MINOR-8).
- **Confirmed non-issues (reviews agreed):** the §2 latent-401 diagnosis is accurate; **no fresh-spawn race** (`putSession` precedes spawn); bridge transparent-id via ma id is sound; the two-header decoupling is a real independent bugfix. Recorded so they are not re-litigated.
- **Accepted value-choices (user-endorsed, not defects):** id = capability (co-drive by sharing a sid); giving up the token's incidental cross-tree resistance on the same-uid boundary; mTLS/uid isolation deferred to roadmap; deleting the secret face itself.
