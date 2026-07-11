# Spec — Transparent peer identity: retire the /mcp secret face, pass through the real traceable ma session id
# 规格 —— 透传对等身份：拆除 `/mcp` 机密面，透传真实可追踪的 ma session id

**Status:** **Draft** (awaiting user review → plan) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Supersedes:** the SECRET-FACE portion of [S5 spec](2026-07-05-ma-native-worker-identity-peer-comms.md) / [ADR-039](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md) (its **D2 machine-secret posture** + the `mcp/worker-tokens.ts` registry) — **preserves ADR-039's D1 per-tree drive model unchanged** · **Depends on:** S5 shipped (`649d243..e02b4a0`), S1 identity env, S3 config→intercom, S4 `/mcp` face · **Decision:** a new ADR (to be written on approval) supersedes ADR-039 §D2 · **Convention:** bilingual, English first.

This spec turns S5's worker identity from a **token-derived unforgeable secret** (a per-worker ≥256-bit crypto-random Bearer resolved server-side through an in-memory registry) into a **transparent, non-secret, real, traceable identifier** — the worker's own ma `session_<ULID>` id, passed through on every `/mcp` callback and resolved against the server's already-authoritative `ma:runtime` state. It is the ma-api instalment of the direction the [ADR-039 user memo (2026-07-11)](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md#L37) recorded and the codex-subagent relay ([codex-active-messaging spec §2.3](2026-07-10-codex-active-messaging.md)) already validated: on a same-uid / loopback boundary with **no threat model**, a per-worker crypto-random token + mint/resolve/revoke registry pays a complexity tax for no matching security value; pass through the real id instead.

本规格把 S5 的 worker 身份从 **token 派生的不可伪造 secret**（per-worker ≥256-bit 密码学随机 Bearer，经内存注册表服务端解析）转为**透明、非机密、真实、可追踪的标识符**——worker 自己的 ma `session_<ULID>` id，每次 `/mcp` 回调透传、对服务端本已权威的 `ma:runtime` 状态解析。它是 [ADR-039 用户备忘（2026-07-11）](../decisions/2026-07-08-ma-native-s5-worker-identity-peer-comms.md#L37)所记方向的 ma-api 落地，也是 codex-subagent relay（[codex-active-messaging spec §2.3](2026-07-10-codex-active-messaging.md)）已验证的范式：在无威胁模型的同-uid / loopback 边界上，per-worker 随机 token + mint/resolve/revoke 注册表付了复杂度税却无对应安全价值；改透传真实 id。

---

## 1. Goal / 目标

**One line.** Delete the ma-api `/mcp` **secret face** (the `mcp/worker-tokens.ts` registry, the `randomBytes(32)` Bearer, the Role-4 "never log / never persist" secret hygiene, the F6 reawaken re-mint + terminal revoke) and replace worker identity with the worker's **own real ma session id, carried in a dedicated non-secret `X-MA-Peer-Session` header** and resolved against the server's authoritative `ma:runtime`. Preserve EVERY S5 capability (per-tree drive D1, depth ceiling, tree isolation, reap respec, quota) unchanged. Enrich audit now that the identity is a real, loggable, traceable id.

**一句话。** 删除 ma-api `/mcp` **机密面**（`mcp/worker-tokens.ts` 注册表、`randomBytes(32)` Bearer、Role-4「绝不 log / 绝不持久化」机密卫生、F6 reawaken 重铸 + terminal revoke），改用 worker **自己的真实 ma session id、承载于独立非机密头 `X-MA-Peer-Session`**、对服务端权威 `ma:runtime` 解析。**完整保留** S5 每一项能力（per-tree 驱动 D1、depth 天花板、tree 隔离、reap 重构、quota）。身份现在是真实、可 log、可追踪的 id，顺势富化审计。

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

### 3.1 Identity resolution: registry lookup → store lookup / 身份解析：注册表查询 → store 查询

- The worker presents its **own real ma session id** in a dedicated header `X-MA-Peer-Session: session_<ULID>` on every `/mcp` callback.
- `resolveCaller(req, store)` reads `X-MA-Peer-Session` → `store.getSession(id)` → `readRuntime(session)` → if it is a callback-capable cloud/bridge session carrying a `tree_id`, resolve to `{kind:"worker", sessionId, depth, treeId}`; header absent / unknown id / non-callback session → `{kind:"operator"}` (uniform, no existence oracle — mirrors today's "unknown token → operator").
- **`depth` and `tree_id` are derived by the server from ITS OWN authoritative `ma:runtime`**, never from anything the worker asserts beyond the id. This is unchanged in spirit from S5 — only the authoritative source moves from "the random token's bound tuple" to "the persisted session state" (which `treeIdOf` already reads). Identity is STILL never derived from the transport `mcp-session-id`.

worker 每次 `/mcp` 回调在独立头 `X-MA-Peer-Session: session_<ULID>` 出示**自己的真实 ma session id**。`resolveCaller` 读该头 → `store.getSession(id)` → `readRuntime` → 若为携带 `tree_id` 的 callback-capable session，解析为 worker 身份；头缺失 / 未知 id / 非 callback session → operator（统一、无存在性 oracle）。**depth/tree_id 由服务端从自己权威的 `ma:runtime` 派生**，绝不信 worker 除 id 外的输入；身份仍绝不从 `mcp-session-id` 派生。

### 3.2 Wire decoupling: two headers, one job each (fixes the latent gate defect) / wire 解耦：两头各司一职（修复潜在门缺陷）

- `Authorization: Bearer <MA_MCP_TOKEN?>` — **only** the operator access gate. Loopback default: absent (permissive). Exposed deploy: the shared token, unchanged.
- `X-MA-Peer-Session: session_<ULID>` — **only** identity. Orthogonal to the gate.
- A callback worker on a **gated** backend now carries BOTH: `Authorization` = the shared token (to pass the gate) AND `X-MA-Peer-Session` = its own id (identity). The latent 401 defect (§2) disappears — the gate and identity no longer collide on one header.
- The [`ma-peers` MCP config](../../managed-agents-api/core/mcp-config.ts#L37) changes: `headers: { "X-MA-Peer-Session": "${MA_MCP_SESSION}" }` (+ `Authorization: Bearer ${MA_MCP_TOKEN}` only when the backend is gated). Injected env `MA_MCP_SESSION` = the worker's own ma id (was `MA_MCP_WORKER_TOKEN` = a random token).

### 3.3 Identity is a CAPABILITY, deliberately (the honest posture) / 身份即能力，刻意为之（诚实姿态）

Holding a valid ma session id **is** the capability to act as that session (drive its tree per D1). This is intentional — the user's explicit call: "能拿到 uuid 就可以用，这甚至可以是 feature". It enables e.g. a cooperating party to co-drive a tree by sharing its id. Consequences, stated plainly (NOT hidden):

持有一个有效 ma session id **即**以该 session 身份行动的能力（按 D1 驱动其树）。这是刻意的——用户明确表态「能拿到 uuid 就可以用，这甚至可以是 feature」。它使协作方可经共享 id 协同驱动一棵树。后果，明写（不藏）：

- **The server authority is the invariant.** Presenting any id — even another session's — CANNOT forge depth (server reads the real `ma:runtime`), CANNOT bypass `MA_MCP_MAX_DEPTH`/quota, CANNOT reach a tree whose id it doesn't hold. A forged id grants only "the D1 rights of that id's tree" — and forging a same-tree sibling's id is **zero new capability** (D1 already lets a worker drive its whole tree).
- **What the secret face used to incidentally resist, and no longer does.** A fully-compromised, bypassPermissions, mesh-member worker B that learns *another tree's* worker A's sid (sids flow freely in the intercom mesh) could `curl` the loopback `/mcp` presenting A's id → enter A's tree. The token scheme resisted this (no A-token in the mesh); transparent-id does not. This is accepted: (a) it requires an already-compromised same-uid worker, squarely inside D2's conceded non-goal (uid isolation); (b) the token scheme's resistance was **incidental and itself incomplete** — a same-uid process can read `/proc/A/environ` to exfil A's token anyway. D2 only ever promised "server-isolates trees + bounds a remote token-less caller + bounds recursion", explicitly NOT "isolates co-resident workers". Transparent-id is **no weaker than D2's stated guarantee**; it drops a layer of unpromised, incomplete incidental protection.
- **The real requirement this routes to the future.** Genuinely resisting a fully-compromised same-uid worker (cross-tree or otherwise) is the domain of **mTLS / separate uid / true isolation** — retained on the roadmap (§7) as the correct tool under a real (cross-uid / multi-tenant) threat model. Transparent-id cleanly routes that need to that future layer instead of a half-measure secret face pretending to cover it.

### 3.4 Deletion vs preservation / 删除面 vs 保留面

**Deleted (the secret face — one indivisible thing):**
- `mcp/worker-tokens.ts` in full (the registry, `randomBytes`, both Maps).
- Role-4 secret hygiene: the "token never in metadata / never logged / `AuthInfo.token=""`" rules and their assertions.
- F6 reawaken re-mint + terminal revoke: a real id is inherently stable across reawaken (id unchanged, `ma:runtime` persisted) and needs no re-mint; terminal has no token to revoke.

**Preserved UNCHANGED (semantics intact):**
- D1 per-tree drive; [`ownership.ts`](../../managed-agents-api/mcp/ownership.ts) dual `operator-conn`/`worker-tree`; F7 reap respec; depth ceiling (`MA_MCP_MAX_DEPTH`) + client `spawn_depth` stripping at the create chokepoint; cross-tree 404 isolation; quota (global + per-conn); mesh membership via S3 inheritance.

### 3.5 Observability enrichment / 观测增强

- The [audit seam](../../managed-agents-api/routes/server.ts#L362) already logs `caller.sessionId`. Post-refactor the wire-presented id == the audit line's id == the persisted `ma:runtime` id — **end-to-end self-consistent, no token indirection layer**.
- Enrich the spawn-chain audit: on `spawn_peer`, emit a structured line `{ parent_session, child_session, tree_id, depth }`. In the secret-face era `parent` could only be a `worker:${sid}` redacted placeholder-shaped value; now it is a real, traceable id.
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
- **Not** touching D1 per-tree semantics, depth, quota, reap, or mesh join.
- **Not** changing the `/v1` HTTP wire (a `/v1` create stays operator, omits identity).
- **Not** a codex or bridge protocol change beyond swapping the callback credential env + header.

## 5. Testing strategy / 测试策略

- **Delete** `mcp-worker-tokens.test.ts` (the registry is gone).
- **Rewrite** `mcp-resolve-caller.test.ts` — token→`X-MA-Peer-Session` header; resolve against a fake store; unknown/absent id → operator (no existence oracle).
- **Rewrite** `mcp-auth.test.ts` — gate + identity are now orthogonal headers; **add a regression**: a gated backend (`MA_MCP_TOKEN` set) still lets a callback worker in (the latent-defect fix), driven by an independent oracle (not the code under test).
- **Update** `s5-callback-injection` / `s5-callback-xagent` / `s5-ownership` / `bridge-peer` / `reawaken` — assert the injected env is `MA_MCP_SESSION` = the real id, and that reawaken does NOT re-mint (id stable).
- **Add** a white-box capability-posture oracle test: presenting an id resolves to that session's `{depth, tree_id}` from the store; a forged id CANNOT raise depth (server-derived) nor cross a tree it doesn't name.
- **Live E2E** (real `claude` callback: `s5-callback-xagent.live`, `bridge-peer-callback.live`, `reawaken.live`, `s5-meshjoin.live`) carry the acceptance — a real worker calls back `spawn_peer` in its own tree with the transparent id, and reawaken survives.
- **Non-vacuous discipline:** every regression/fix test must be shown to fail without the fix (revert-red / restore-green), and wire/format correctness judged by an independent oracle, not self-consistent encode↔decode.

## 6. Doc governance / 文档治理

- **New ADR** in `docs/decisions/` records this decision, cites the ADR-039 memo, and **supersedes ADR-039 §D2's secret-face posture while explicitly preserving D1**. Annotate ADR-039 with a superseded-in-part pointer (strike/notate the machine-secret paragraphs, do NOT delete — `dont-lose-history`).
- **Update** the S5 spec's status + the `ARCHITECTURE` identity section to describe transparent-id.
- **Update** any `MA_MCP_WORKER_TOKEN` references in docs → `MA_MCP_SESSION` + the header.

## 7. Roadmap retained (NOT cut) / 保留的路线图（未砍）

**mTLS / separate-uid / true isolation** stays an open roadmap item: the correct mechanism to resist a fully-compromised same-uid worker under a real cross-uid / multi-tenant threat model. This spec deliberately does NOT implement it and deliberately does NOT let its absence block the secret-face removal — the two are orthogonal (a secret on a same-uid boundary never delivered uid isolation anyway). When a real threat model arrives, that layer is where cross-tenant identity integrity belongs.

**mTLS / 独立 uid / 真隔离**保留为开放路线图项：在真实跨-uid / 多租户威胁模型下抵抗完全失陷同-uid worker 的正确机制。本规格刻意不实现它、也刻意不让它的缺席阻挡机密面移除——二者正交（同-uid 边界上的 secret 本就从未交付 uid 隔离）。真威胁模型到来时，跨租户身份完整性归属那一层。
