# Plan S4 — HTTP MCP server face for ma-api
# 计划 S4 —— ma-api 的 HTTP MCP server 面

**Status:** Draft for review (rev 3 — two adversarial rounds folded, both reviewers AGREED-RESOLVED) · **Implements:** spec [`../specs/2026-07-05-ma-native-http-mcp-face.md`](../specs/2026-07-05-ma-native-http-mcp-face.md) (Draft→Accepted on completion) · **Depends on:** S1 (cwd/spawn-mode), S3 (config passthrough), S2 (durable `send_and_wait`) — all Accepted & on `main` · **Blocks:** S5 · **ADR on completion:** ADR-038 · **Precedent:** [ADR-034](../decisions/2026-07-04-codex-mcp-face.md) codex-broker MCP face (topology INVERTED — see §2) · **Convention:** bilingual, English first.

> **Judging axis for every implementer/reviewer subagent (non-negotiable):** long-term-correctness over ROI · never a minimal subset — fully wire native support · permissive-by-default, restriction opt-in · Role-4 wire fidelity (SessionObj faithful to the Anthropic SDK `.d.ts`; non-SDK data only inside `metadata["ma:runtime"]` as a JSON string; never new top-level fields; never touch `SessionStatus`). Behavior-first tests with an **independent** MCP client oracle; verify wire against the MCP spec / sdk `.d.ts`, never self-consistent encode↔decode.

---

## 0. H3 transport spike — SETTLED (pre-plan, done) / H3 传输 spike —— 已定论

**Option (a): `WebStandardStreamableHTTPServerTransport` is a drop-in for ma-api's Bun `fetch`-handler.** Proof: [`../../exp/ma-s4-h3-spike/`](../../exp/ma-s4-h3-spike/) (committed `5d2a76c`). An independent sdk `Client` completed `initialize`+`tools/list`+`tools/call` against a Bun-hosted `/mcp` ($0, A6t core PASS). No hand-rolled framing, no Node-compat shim.

**What the spike does NOT settle (adversarial-review, folded into P1 obligations — see [`exp/ma-s4-h3-spike/README.md`](../../exp/ma-s4-h3-spike/README.md) "Scope"):** (i) the *production wrapper* — the spike ran a **bare `Bun.serve`**, not through ma-api's `handle()`/`route()`/`reqCtx.run`, which mutates response headers (`server.ts:588`) and wraps throws into a non-MCP `ERR(500)`; whether a streaming MCP `Response`'s headers are mutable there is a **P1 test**. (ii) **multi-client** — the spike is N=1; concurrent clients, `DELETE`/`onclose`, GET-SSE, reject-on-unknown-session are **P1 tests**. (iii) **wire-oracle independence** — spike is sdk↔sdk (fine for the Bun-seam, not for cross-implementation wire); P1 adds a **raw JSON-RPC oracle**; real-`claude`-client compat is exercised at S5.

sdk **pinned to `1.29.0`** (the version whose `webStandardStreamableHttp.js` export the spike proved) + `zod 4.4.3`, declared in ma-api's `package.json` (they resolve today only via a sibling's declaration + hoisting — fragile) + a P1 selfcheck that fails if the import path drifts.

---

## 1. One-line goal & acceptance / 一句话目标与验收

**Goal.** Co-mount a Streamable-HTTP MCP server at `/mcp` inside ma-api's existing Bun server, exposing the session lifecycle as MCP tools, so **any MCP client — including a spawned worker — can programmatically create and drive a same-project peer**, with auth, per-connection ownership scoping, and a churn-proof spawn quota because the topology is shared/multi-client/remote/authenticated.

**Acceptance (spec §6):** A6 (full peer turn), A6c (`cwd`→project), A6s (`send_and_wait` durable over an idle gap), A6a (auth), A6q (spawn quota bounds the fork-bomb), A6t (independent-client handshake — spike core PASS + P1 obligations), Non-regression (`/v1/*` + SDK fidelity untouched).

---

## 2. Architecture — direct-drive the engine, additive `/mcp` module / 架构

New module **`managed-agents-api/mcp/`**, mirroring codex-broker's clean `src/mcp/` axis:

| File | Role |
|---|---|
| `mcp/tools.ts` | **Transport-free** tool descriptors `{name, description, params, handler}` bound to an *engine facade*. `$0`-testable WITHOUT the sdk (codex `tools.mjs` precedent). Handlers translate engine results → MCP `{content:[{type:"text",text}]}` and surface failures LOUDLY as text (never swallow, never hang). |
| `mcp/server.ts` | Maps `params`→`zod` `inputSchema`, `registerTool`s into an `McpServer`; owns the stateful `WebStandardStreamableHTTPServerTransport` + `Map<mcpSessionId,{transport,server,ctx,lastSeen}>`; exports `handleMcpRequest(req)→Response`. **Contract:** an unknown/evicted `mcp-session-id` on a non-initialize request → **404** (never silently spin a fresh server, or quota/ownership keyed on the id would reset). **Eviction is defined (round-2 residual):** an `mcp-session-id` idle past `MA_MCP_SESSION_TTL_MS` (default 30m, `lastSeen`-tracked) is evicted and its owned peers run the **same reap as `onclose`** (§3a) — this closes the silently-abandoned POST-only client that never sends `DELETE` (Streamable-HTTP is request/response, so `transport.onclose` fires only on `DELETE`/SSE-abort, not on abandonment). |
| `mcp/auth.ts` | `MA_MCP_TOKEN` gate (A6a) — verified **on every request, every method** (constant-time), independent of session state. Plus DNS-rebinding/Origin protection + refuse-unauth-when-non-loopback (§4). |
| `mcp/quota.ts` | **Churn-proof global** `/mcp`-origin spawn quota + terminal-hook slot accounting (§5). |
| `mcp/ownership.ts` | Per-connection ownership map: drive/observe/archive tools reject a `session_id` the caller didn't spawn (§3a). |
| `mcp/engine-facade.ts` | The seam: `createSessionInternal`, `sendTurnInternal`, `awaitIdleText`, `subscribeWithBackfill`, `tailEvents`, `interruptSession`, `listSessions`, `archiveSession`, `respondGate`, `createAgentInternal`, `createEnvInternal` — direct in-process calls into the SAME `store`/`live`/`emit`/`spawnCloudWorker` machinery the `/v1/*` routes use. **Zero new execution path** (spec §3). |

**Co-mount seam.** In `routes/server.ts` `route(req)`, add the `/mcp` branch **after** the content-length guard (L625-629) so `/mcp` is not exempt from body limits, but with a **higher `/mcp`-specific cap** `MA_MCP_MAX_BODY_BYTES` (a legit `spawn_peer` carries a big `system_prompt`/`config`/`mcp_servers`) — **decided: after the guard, relaxed cap** (F8). `handleMcp` is built inside `buildServer` (closes over `store`/`live`/`emit`/`spawnCloudWorker` + the facade). **`handle()` wrapper (F9):** the `/mcp` branch returns the transport `Response` **without** the `res.headers.set("x-request-id")` mutation (a streaming MCP `Response` may have immutable headers) — special-case `/mcp` in `handle()`; P1 proves it end-to-end through the real wrapper.

**Two refactors called out explicitly (equal risk, NOT hidden) (F5, F6):**
1. Extract **`createSessionInternal(body)`** from `POST /v1/sessions` (L692-826). It has **≥9 `Response` return points** (400/503/404/404/409/bridge-400/codex-503/400/503 + success) → it returns a **discriminated result** `{ok:true, session} | {ok:false, status, type, message}`, and `/v1/sessions` re-wraps into the **exact** ERR envelopes. This is a **behavior-preserving, envelope-pinned** refactor (NOT a byte copy). Must be `async` (bridge/codex `await driver.start()`) and read the **live mutable `codexConn` holder** (reassigned on death/respawn), never a captured value. **P2 adds explicit `/v1` error-envelope tests** to pin the contract beyond the existing suite.
2. Extract **`sendTurnInternal(sessionId, events)`** from the inline `POST events` block (L933-986) — it interleaves reawaken (L950-959), batch validation (L966-971), echo+emit (L973-977), driver dispatch (L980-982), `armIdle` (L984). `send`/`send_and_wait` MUST route through this (NOT a shortcut `l.session.send(ev)`, which would bypass reawaken/echo/validation/armIdle = a new execution path violating spec §3 + A6s). Same discriminated-result + envelope-pinning discipline as (1).

**Why direct-drive, not loopback `fetch`:** ADR-034 lesson + Bun loopback SSE-priming quirk (`server.ts:874`).

---

## 3. Tool surface (final) / 工具面(最终)

`session_id` = the ma-api session id (the `spawn_peer` return), distinct from the transport's `mcp-session-id` (the client connection handle, = the ownership key).

| Tool | Params | Notes |
|---|---|---|
| **`spawn_peer`** | `cwd?`, `spawn_mode?`, `model?`, `system_prompt?`, `mcp_servers?`, `allowed_tools?`, `permission_mode?`, `config?`, `prompt?` | **headline.** Auto-mints a throwaway agent+env (permissive S3-inherit) → returns `session_id`. **Default `permission_mode: bypassPermissions`** so a self-serving peer runs its tools without wedging on a gate (F1) — permissive-default; an explicit `permission_mode` opts into gating. `cwd` default = server cwd (a worker passes its own — S5). Optional `prompt` = spawn **and** `send_and_wait` the first turn. Subject to the §5 quota; recorded in the ownership map. |
| **`send`** | `session_id`, `text` | async inject one `user.message`; returns ack. Ownership-checked. |
| **`send_and_wait`** | `session_id`, `text`, `timeout_ms?` | **primary.** inject via `sendTurnInternal` + `awaitIdleText`; return the completed-turn assistant text. **Resolves ONLY on `status_idle{stop_reason.type==="end_turn"}`** (F1: `status_idle` is ALSO emitted for `requires_action` gates — `session.ts:290` — and `end_turn`/`translate.ts:39`; a naive "any status_idle" returns misleading partial text). On `requires_action` → return `[requires_action]` naming the pending tool + `event_ids` and pointing at `respond` (never a silent partial). On timeout → accumulated partial + `[timeout]`. Durable over a gap via `sendTurnInternal`'s reawaken (S2). |
| **`respond`** | `session_id`, `event_id`, `decision` (`approve`\|`deny`), `input?` | answer a `requires_action` permission gate so a **restricted** peer (non-bypass `permission_mode`) can be driven through `/mcp` (F1). Emits a **`user.tool_confirmation`** inbound through `sendTurnInternal` (the ma cloud-driver path is `resolveConfirmation` at `session.ts:294`, accepted by the POST-events validator `server.ts:969` — there is NO `resolveGate`). **Scope:** covers permission gates only; `spawn_peer` mints no custom tools, so the custom-tool `requires_action` (`session.ts:274-279`, needs a result payload via `user.custom_tool_result`) is out of scope for S4. Ownership-checked. |
| **`tail_events`** | `session_id`, `after_seq?`, `limit?` | poll-style drain via `store.listEvents` seq cursor (codex precedent, `$0`-testable); returns `{events, last_seq}`. Ownership-checked. SSE-push is a scoped follow-up. |
| **`interrupt`** | `session_id` | `child.kill(SIGINT)`. Ownership-checked (F7: else client B interrupts A's peer + races A's `awaitIdleText`). |
| **`list_sessions`** | `status?`, `limit?`, `page?` | **scoped to the caller connection's owned peers** (F7: not a global enumerate that leaks `/v1`-created + other clients' sessions). |
| **`archive`** | `session_id` | archive/terminate. Ownership-checked (F7: else unauthenticated cross-client destruction). Frees a quota slot (§5). |
| **`create_agent`** / **`create_environment`** | passthrough model/system/mcp_servers/tools · config `{type,cwd,spawn_mode,config_dir}` | advanced escape hatch (explicit pre-creation vs `spawn_peer`'s mint). |

### 3a. Per-connection ownership (F7) / 逐连接归属

`mcp/ownership.ts`: `owner: Map<sessionId, mcpSessionId>` — `spawn_peer` records the spawning connection. `send`/`send_and_wait`/`respond`/`tail_events`/`interrupt`/`archive` reject a `session_id` not owned by the calling `mcp-session-id` with **404 not_found** (don't leak existence). `list_sessions` enumerates only the caller's owned set. **Scope honesty:** ownership is keyed on the connection's `mcp-session-id`; a reconnect (fresh id) loses drive access to prior peers — **durable cross-reconnect ownership is a S5 concern** (worker identity). This is the S4-honest bound and it fully closes the cross-*client* drive/leak hazard.

**Owner-disconnect lifecycle (NEW-ISSUE #1, MED — folded):** since ownership is per-connection and S4 has no durable cross-reconnect ownership, an owner that disconnects (`onclose`/`DELETE`) can reach its peers **never again**; leaving them live→hibernated would strand global quota slots (§5) for up to the 24h hibernate TTL → 32 connect-spawn-disconnect cycles spawn-dead the host. **Decision:** on transport `onclose`, **archive the connection's owned non-terminal peers** (frees the child + the quota slot), the codex-broker `_exit-on-disconnect` reaper precedent. Opt-out `MA_MCP_KEEP_ORPHANS=1` for the future S5 durable-ownership world (keep resumable, slot released-but-uncounted). This does NOT touch A6s: between-turn hibernation with the owner's connection still OPEN keeps the peer resumable; only owner *disconnect* reaps.

---

## 4. Auth + network posture (A6a) / 鉴权与网络姿态

`mcp/auth.ts`: if `MA_MCP_TOKEN` set → require `Authorization: Bearer <token>` on **every** `/mcp` request (POST/GET/DELETE), constant-time compare, **before** `transport.handleRequest` (F11: NOT initialize-only — else a valid `mcp-session-id` drives unauthed). Missing/wrong → 401. If unset → allowed behind the loopback perimeter. **F12:** (a) configure the transport's `allowedHosts`/`allowedOrigins` + `enableDnsRebindingProtection` (defends a loopback bind against browser DNS-rebinding — `/mcp` `spawn_peer` is effectively arbitrary local `claude` exec); (b) **refuse to serve `/mcp` unauthenticated when `MA_BIND` is non-loopback** (a `spawn_peer`-open-to-the-network posture is secure-by-default-off). README documents `MA_MCP_TOKEN`. A worker gets the token injected at spawn (S5).

---

## 5. Spawn quota (A6q) — churn-proof, hibernate-aware / spawn 配额

The rev-1 per-`mcpSessionId` cap was **refuted** (F3): a caller opens N `initialize` handshakes → N fresh budgets → unbounded; and a per-client cap gives **zero** bound on a recursive cross-client tree. Rev-2 swung to global-only, which the architect flagged over-corrects (NEW-ISSUE #2): global-only drops the per-connection budget → one abusive connection grabs all 32 slots and starves other legitimate self-serving-Claude connections. **Rev-3 — LAYERED (both caps, never-minimal):**

- **Global `/mcp`-origin concurrent-spawn cap (churn-proof HOST bound):** `MA_MCP_SPAWN_QUOTA` (default **32**, well under `maxSessions=1000` so `/v1` keeps headroom). `mcp/quota.ts` holds a **global** `mcpSpawned: Set<sessionId>`; `spawn_peer` rejects when `mcpSpawned.size >= quota`. Keyed on nothing the client controls → **not** bypassable by re-`initialize`. This is A6q's fork-bomb bound (the host can't be fork-bombed) — met at S4, before S5 wires the recursive callback.
- **Per-connection sub-cap (the spec's "its budget" — noisy-neighbor bound):** `MA_MCP_SPAWN_QUOTA_PER_CONN` (default **8**) caps one `mcp-session-id`'s concurrent owned peers. A re-`initialize` churn evades the per-conn cap but still hits the global → host stays bounded; the per-conn cap stops a *single* cooperative-but-greedy connection from starving others. Both enforced (spec A6q language is literally "a client … beyond **its budget**" = the per-conn cap; the global cap is the churn-proof host-survival layer added ON TOP, not instead of).
- **Reserve/release discipline (F4 nit):** the check-and-reserve of BOTH counters is **synchronous before any `await`** (mirroring the reawaken guard's before-await pattern, else two concurrent `spawn_peer`s TOCTOU-overshoot); **roll back the reservation** if `createSessionInternal` returns `{ok:false}` or throws (else a failed spawn leaks a slot).
- **Hibernate-aware accounting (F4):** a spawned peer occupies its slot(s) while **live OR hibernated** (resumable), freed only on **terminal** (archive/terminate/24h TTL sweep/owner-disconnect reap §3a). Else the evasion "spawn 8 → let them hibernate → spawn 8 more, all resumable → unbounded." The decrement is hooked into the terminal paths keyed by ma `sessionId` (`sinkFor` terminal branch `server.ts:512`, `terminateLive`, `sweepHibernated`) → `mcpSpawned.delete(sessionId)` + per-conn decrement + `owner.delete(sessionId)`. **Note the edit surface:** three more sites in the high-collision `server.ts` — coordinate.
- **Per-tree depth (honestly S5, not smuggled into A6q):** `spawn_peer` injects `MA_MCP_SPAWN_DEPTH` into each worker's env; a callback (S5) forwards+increments it and rejects beyond `MA_MCP_MAX_DEPTH` (default 3). In S4 external clients are depth 0 and there is no callback, so **depth cannot fire in S4** — it is therefore **documented as the S5 refinement for tree *shape*, NOT counted as the S4 fork-bomb bound.** The S4 fork-bomb bound is the churn-proof global cap above. **A6q re-mapped:** S4 satisfies A6q via the global concurrent cap; S5 adds per-tree depth. The absolute backstop remains `maxSessions=1000`.

---

## 6. `send_and_wait` internals (A6/A6s) — race-free / 内部机制

**F2 (verified against `server.ts:512-518`):** `sinkFor` fans out **synchronously to currently-attached subscribers with NO replay for a late subscriber.** A pure post-hoc `subscribe` races the turn's `agent.message`+`status_idle` emitted between `sendTurnInternal` and the attach → silent `[timeout]` empty. **Fix:** `awaitIdleText` uses **`subscribeWithBackfill(sessionId, sinceSeq, onEvent)`** — extracted from the SSE handler's proven **attach-first → backfill-from-`store.listEvents(sinceSeq)` → dedup-by-seq** dance (`server.ts:869-925`), reused by BOTH the SSE route and `awaitIdleText` (no duplication). It:
- resolves on `status_idle{end_turn}` (F1), surfaces `requires_action` (F1), times out to partial+`[timeout]` (never-swallow);
- reads the assistant-text event shape from **ACTUAL emitted events** (independent oracle = a real fake-claude turn's event log), never assumed ([[verifying-authoritative-claims]]);
- subscribes to the **CURRENT live entry's Set AFTER** `sendTurnInternal`'s synchronous reawaken completes (F14: `reawaken` mints a fresh Set `server.ts:537`; attaching to a pre-reawaken/hibernated Set misses everything → A6s silently fails). Backfill-from-log also covers the redis-pump attach latency.

---

## 7. Phased implementation (TDD, subagent-driven, pathspec commits) / 分阶段实施

Each phase: fresh implementer subagent (TDD) + task reviewer + pathspec commit on green + next. `bun test` green each phase. **Coordinate-first shared surfaces (F6 note):** `managed-agents-api/package.json` (declare sdk+zod) and `routes/server.ts` (the two extractions) are high-collision — `send` a heads-up + confirm zero overlap before touching them.

- **P1 — transport + wrapper + wiring skeleton.** `mcp/server.ts` (stateful map + unknown-session→404), co-mount `/mcp` **after** the body guard **through `handle()`/`route()`** (F9 header-mutation fix), pin sdk `1.29.0`+zod in `package.json` + import-path drift selfcheck. `mcp/tools.ts` with `list_sessions` only. **Tests ($0):** (a) independent sdk client `initialize`+`tools/list`+`tools/call` through the **real `buildServer`** (not bare serve) — closes F9; (b) a **genuinely hand-rolled raw JSON-RPC oracle** (its own HTTP POST + `Accept: application/json, text/event-stream` + SSE `event:`/`data:` parse + JSON-RPC envelopes — **NOT** a `StreamableHTTPClientTransport` wrapper, else it collapses back to sdk↔sdk) doing the same handshake, asserted against **MCP-spec constants** (negotiated `protocolVersion ∈ SUPPORTED_PROTOCOL_VERSIONS`, an `mcp-session-id` response header, spec SSE framing) — W1; (c) **2 concurrent clients** + `DELETE`/`onclose` + unknown-session→404 (F10).
- **P2 — `createSessionInternal` extraction + `create_agent`/`create_environment`/`spawn_peer`.** Discriminated-result contract + **`/v1` error-envelope tests** (F6). Convenience mint, `bypassPermissions` default (F1), ownership record + quota slot (§5, §3a). **Tests ($0 fake-claude):** `/v1/sessions` envelopes unchanged; `spawn_peer` spawns a session (A6 spawn half); A6c cwd→env config.
- **P3 — `sendTurnInternal` extraction + `send`/`send_and_wait`/`respond`/`tail_events`/`interrupt`.** `subscribeWithBackfill`, end_turn-gated `awaitIdleText`, seq-cursor `tail_events`, ownership checks on all (§3a). **Tests ($0 fake-claude, independent MCP client oracle):** `spawn_peer`→`send_and_wait text:"<nonce>"`→assert assistant text `=== "echo:<nonce>"` (W2: the fake `fake-claude.mjs:19` emits `echo:${fullSentText}`, so send the **bare** nonce, not `"say <nonce>"`, to keep the assertion exact; the `echo:` prefix proves an *assistant* emission, not the caller's own echoed `user.message`; the unique nonce proves *this* turn, not a stale replay — equivalently assert `startsWith("echo:") && includes(nonce)` if a sentence wrapper is wanted); `requires_action` path returns the gate + `respond` resolves it (restricted-mode peer); `tail_events` drains; cross-connection drive → 404 (F7); race-hammer `send_and_wait` (rapid send→wait) to exercise F2 backfill.
- **P4 — auth (A6a) + quota (A6q) + network posture.** `mcp/auth.ts` (per-request every-method + DNS-rebind + non-loopback guard, F11/F12), `mcp/quota.ts` (layered global+per-conn, churn-proof + hibernate-aware terminal hook + synchronous-reserve/rollback, F3/F4/#2), owner-disconnect reap (§3a, #1) **+ idle-TTL eviction of an abandoned `mcp-session-id` wired to the same reap (round-2 residual)**, depth env injection (F15: rides in env, never a `SessionObj` top-level field). **Tests ($0):** tokenless-loopback works; wrong token→401 on every method incl. a request bearing a valid session id; **per-conn N+1 spawn→rejected**; **global cap: re-`initialize`-then-spawn past global→STILL rejected** (churn-proof, F3/#2); spawn→hibernate→spawn more → still capped (hibernate-aware, F4); **connect→spawn→disconnect ×N → slots freed, host not spawn-dead** (owner-disconnect reap, #1); failed spawn (bad env)→slot rolled back (F4); non-loopback bind unauth → `/mcp` refused (F12).
- **P5 — gated `CCM_LIVE` E2E (real peer turn).** `scenarios/e2e-mcp-face.mjs` gated behind `CCM_LIVE`: independent client → `spawn_peer` → `send_and_wait "say MAGENTA-<n>"` → assert real assistant text (A6/A6s end-to-end). **Billed but PRE-APPROVED** (2026-07-07 user directive: all E2E using this project + the real upstream model are pre-approved — run without asking; still judicious about token cost).

---

## 8. Test strategy / 测试策略

Behavior-first with an **independent MCP client** (sdk `Client` AND a raw JSON-RPC oracle for the handshake — W1) as oracle, NOT ma-api's own caller. `$0` fake-claude tiers (P1–P4) prove wiring with a **discriminating** oracle (`echo:<nonce>`, not "contains X" — W2); the gated `CCM_LIVE` E2E (P5) proves a real turn. Wire verified against the MCP spec / sdk `.d.ts` ([[intercom-test-discipline]], [[verifying-authoritative-claims]]). Non-regression: the full existing suite (225 tests) + the new `/v1` envelope tests stay green; `/v1/*` untouched.

---

## 9. Living-doc + ADR on completion / 完成时活文档与 ADR

- [`managed-agents-api/README.md`](../../managed-agents-api/README.md): `/mcp` face section + tool table + `MA_MCP_TOKEN` / `MA_MCP_SPAWN_QUOTA` / `MA_MCP_SPAWN_QUOTA_PER_CONN` / `MA_MCP_MAX_DEPTH` / `MA_MCP_MAX_BODY_BYTES` / `MA_MCP_KEEP_ORPHANS` env rows + the network-posture note.
- [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md): ma-api gains a **fifth face**. **(Impl note: no `docs/ARCHITECTURE.md` exists — the ma-api living-doc is [`managed-agents-api/README.md`](../../managed-agents-api/README.md), where the fifth-face section + env rows landed.)**
- **ADR-038**: co-mount + Streamable-HTTP (WebStandard-over-Bun) + direct-drive-the-engine + inverted-topology auth/ownership/quota, x-ref ADR-034; records the two extractions + the A6q churn-proof-global vs S5-depth split. Flip spec S4 Draft→Accepted with the ADR (spec-owner sign-off, ADR-034 pattern).

---

## 10. Adversarial-review findings folded in (traceability) / 复审发现折叠追溯

Two independent adversarial reviews (architecture + wire/discipline) at the plan boundary. Every finding and its disposition:

| # | Finding (sev) | Disposition |
|---|---|---|
| F1 | `send_and_wait` resolves on wrong `status_idle`; no gate-answer tool (HIGH) | **Adopted.** Gate on `end_turn` (§6); add `respond` tool; `spawn_peer` defaults `bypassPermissions` (§3). Verified `session.ts:290`/`translate.ts:39`. |
| F2 | subscribe-after-emit race → silent timeout (HIGH) | **Adopted.** `subscribeWithBackfill` attach-first→backfill→dedup (§6). Verified `server.ts:512-518`. |
| F3 | per-`mcpSessionId` quota bypassable by re-init; depth inert in S4 (HIGH) | **Adopted.** Churn-proof global cap is the S4 bound; depth honestly re-mapped to S5 (§5). |
| F4 | quota/hibernate slot bookkeeping undefined (HIGH) | **Adopted.** Slot held while live-or-hibernated, freed on terminal via hook (§5). |
| F5 | `sendTurnInternal` extraction unlisted (HIGH) | **Adopted.** Second explicit extraction (§2, P3). |
| F6 | `createSessionInternal` not byte-equivalent (HIGH) | **Adopted.** Discriminated-result + envelope-pinned tests; async; live `codexConn` (§2, P2). |
| F7 | no per-client ownership on drive/observe tools (HIGH) | **Adopted.** `mcp/ownership.ts`; per-connection scoping (§3a). |
| F8 | co-mount vs body guard (MED) | **Adopted.** After guard, relaxed `MA_MCP_MAX_BODY_BYTES` (§2). |
| F9 | `handle()` header-mutate on streaming Response; spike bypassed wrapper (MED) | **Adopted.** Special-case `/mcp` in `handle()`; P1 through-wrapper test (§2, P1). |
| F10 | spike N=1 (MED) | **Adopted.** P1 multi-client + DELETE + unknown-session tests; spike README corrected (§0, P1). |
| F11 | auth must be per-request every-method (MED) | **Adopted.** §4. |
| F12 | no DNS-rebind / non-loopback guard (MED) | **Adopted.** §4. |
| F13 | sdk version unpinned (MED) | **Adopted.** Pin `1.29.0` + drift selfcheck (§0, P1). |
| F14 | reawaken Set-swap orphans subscriber (LOW) | **Adopted.** subscribe CURRENT Set after reawaken (§6). |
| F15 | ensure no quota/depth leak into `SessionObj` (LOW) | **Adopted.** depth in env; per-session facts only in `metadata["ma:runtime"]` (§5, P4). |
| W1 | spike oracle sdk↔sdk, not wire-independent (HIGH) | **Adopted.** Raw JSON-RPC oracle in P1; real-claude compat at S5 (§0, §8). |
| W2 | `$0` "contains X" oracle vacuous (HIGH) | **Adopted.** `echo:<nonce>` discriminating oracle (P3, §8). |

**Round-2 closure (both reviewers returned to the same finding set):** architecture reviewer — **all F1–F15 AGREED-RESOLVED**; wire reviewer — **W1, W2 AGREED-RESOLVED**. Round-2 raised issues folded into rev-3:

| # | Finding (sev) | Disposition |
|---|---|---|
| NEW-1 | owner-disconnect strands global quota slots up to 24h (MED) | **Adopted.** On transport `onclose`, archive owned non-terminal peers (frees slot + child); `MA_MCP_KEEP_ORPHANS` opt-out (§3a). |
| NEW-2 | global-only quota drops per-conn budget → cross-client starvation (MED) | **Adopted.** Layered: global (host, churn-proof) + per-conn sub-cap (noisy-neighbor, spec "its budget") (§5). |
| F1-nit-a | `resolveGate` is phantom (LOW) | **Adopted.** `respond` emits `user.tool_confirmation` → `resolveConfirmation` (`session.ts:294`) (§3). |
| F1-nit-b | `respond` covers permission gates only (LOW) | **Adopted.** Scoped explicitly; `spawn_peer` mints no custom tools (§3). |
| F4-nit | release-on-spawn-failure + synchronous reserve (LOW) | **Adopted.** Reserve before await, roll back on `{ok:false}`/throw (§5). |
| W1-nit | raw oracle must be hand-rolled, spec-const asserted (LOW) | **Adopted.** P1(b) tightened. |
| W2-nit | `echo:<nonce>` string vs fake's `echo:${full}` (LOW) | **Adopted.** Send bare nonce, assert `=== "echo:<nonce>"` (P3). |

**Not adopted (recorded):** hand-rolled JSON-RPC framing / Node-compat shim for the *server* transport (spike retired the risk); loopback `fetch` into `/v1/*` from tools (ADR-034 direct-drive + Bun SSE-priming quirk); a per-handle ring buffer for `tail_events` (the persisted seq-log already gives durable replay).
