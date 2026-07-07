# Plan S5 — Worker identity & peer communication
# 计划 S5 —— worker 身份与 peer 通信

**Status:** Draft for review · **Implements:** spec [`../specs/2026-07-05-ma-native-worker-identity-peer-comms.md`](../specs/2026-07-05-ma-native-worker-identity-peer-comms.md) (Draft→Accepted on completion) · **Depends on:** S4 (`/mcp` face to call back into), S1 (identity env), S3 (project `.claude` → intercom; inherit mode) — all Accepted & on `main` · **Blocks:** none (top of stack) · **ADR on completion:** ADR-039 · **Convention:** bilingual, English first.

> **Judging axis (non-negotiable):** long-term-correctness over ROI · never a minimal subset · permissive-by-default, restriction opt-in · **security-by-default** (a per-worker credential = lifecycle control; the S0 §6 risk #3 — token exfil via prompt injection — is mitigated by per-worker scoping + the S4 A6q quota, NOT ignored) · Role-4 wire fidelity (identity/parent/depth ride in worker ENV + `metadata["ma:runtime"]`, never new top-level `SessionObj` fields, never touch `SessionStatus`) · behavior-first tests with a **cross-agent** oracle (verify from the mesh's / the sibling's side, never the worker's self-report — [[verifying-authoritative-claims]]).

---

## 0. Two load-bearing unknowns — RESOLVED at plan time (not assumed) / 两个承重未知——计划期已定

1. **Per-worker callback auth transport (the H3-equivalent):** can a spawned `claude` worker's `--mcp-config` HTTP entry carry a per-worker `Authorization` header so its callback into `/mcp` is authenticated **as that specific worker**? **RESOLVED — YES**, via official Claude Code docs (WebFetch-verified, `https://code.claude.com/docs/en/mcp`, 2.1.x): an `{"type":"http","url":"...","headers":{"Authorization":"Bearer ${VAR}"}}` entry is the official shape, and **`headers` values support `${VAR}` / `${VAR:-default}` env interpolation**. So the worker's config references `${MA_MCP_WORKER_TOKEN}` and the spawn injects that env. **Load-bearing caveat:** if `${VAR}` is unset with no default, Claude Code **fails to parse the whole config** (the server won't load) — so the token env MUST be injected before the config references it (the plan orders this). `headersHelper` (a command that emits JSON headers, auto-re-run on 401/403 in 2.1.193+) is the rotation-friendly alternative, evaluated in §4. A billed live confirmation folds into P1's E2E (no separate pre-plan spike — the docs are authoritative, unlike S4's genuinely-uncertain Bun-transport compat).
2. **Mesh membership in a headless worker:** does a headless `claude … stream-json` subprocess actually load the project `.claude/` (incl. the intercom plugin) and register in the mesh? **RESOLVED — YES (mechanism confirmed)**: the S3-documented "permissive-inherit footgun" (a HEAVY operator `~/.claude` can WEDGE a headless turn) is direct evidence that **headless workers DO run SessionStart hooks + load plugins/MCP**. So inherit-mode + project cwd → the project's intercom plugin registers on startup. **Infra note:** intercom is **Redis-only (fail-fast if no redis)** — so the real mesh-join E2E is gated on `CCM_LIVE` + a live redis; the identity/callback/depth wiring is `$0`-testable with fake claude.

---

## 1. Goal & acceptance / 目标与验收

**Goal.** Make a spawned worker a **first-class peer**: it knows its own session id + who spawned it, can **call back into `/mcp`** (drive its tree, spawn sub-peers, report to its caller) with an **unforgeable per-worker identity**, and — because cwd=project + inherit mode (S3) — **auto-joins the intercom mesh**. This retires the "worker = un-isolated remote-controlled打工仔, not a peer" framing.

**Acceptance (spec §5):** A7 (own id + parent known + successful `/mcp` callback + appears in a real intercom `list` + reachable by peer `send`), A7p (recursive `spawn_peer` bounded by the now-**live** S4 A6q depth+quota — no unbounded fork), A7m (mesh membership is a consequence of loading project config, not bespoke code; isolated/allowlist without intercom → `/mcp`-only, documented), A7h (honest parent — real id when spawned as a peer, null/operator marker otherwise, never fabricated).

---

## 2. Architecture — three enablers + a per-worker credential + per-tree ownership / 架构

S5 composes S1 (identity env) + S3 (project config → intercom) + S4 (`/mcp`), adding a small peer-comms surface. The two genuinely new pieces are a **per-worker callback credential** (unforgeable identity) and **per-tree ownership** (generalizing S4's per-connection ownership so a tree cooperates while trees stay isolated).

Seams touched (all `managed-agents-api/`): `cloud-driver/session.ts:87` (the env-injection point — already threads `identity`/`configDir`/`spawnDepth`), `core/mcp-config.ts` (add the callback server entry to the worker's `--mcp-config`), `mcp/auth.ts` (resolve a per-worker token → identity), `mcp/tools.ts` + `mcp/ownership.ts` + `mcp/quota.ts` (attribute depth/parent/ownership from the resolved identity), `core/argv.ts` (the optional `--append-system-prompt` identity line).

---

## 3. Enabler 1 — identity injection (env + system-prompt) / 身份注入

Extend the `session.ts` spawn-env seam. When a session is spawned (esp. via `spawn_peer`), inject:
- `CLAUDE_CODE_REMOTE_SESSION_ID` = own ma session id (S1 already; make it always-on for `/mcp`-spawned peers regardless of `MA_INJECT_REMOTE_IDENTITY`, or gate consistently — plan decides).
- `MA_MCP_URL` = the base URL of this ma-api (`http://127.0.0.1:<PORT>`), so the worker knows where to call back.
- `MA_MCP_WORKER_TOKEN` = a **per-worker minted token** (§4).
- `MA_PARENT_SESSION_ID` = the spawning worker's ma session id when born via a worker's `spawn_peer`; a **null/`operator` marker** when created directly by an external client (A7h — never fabricated).
- `MA_MCP_SPAWN_DEPTH` = the worker's depth (S4 already injects; now consumed, §6).
- **`--append-system-prompt`** an identity line (the open-Q → BOTH): env is authoritative, the prompt makes the model *reason* about identity ("You are a spawned peer of the ma-api mesh. Your session id is X. You were spawned by Y. You can call the `mcp__ma-peers__*` tools to drive your peer tree or spawn sub-peers (bounded by a depth/quota). You are a member of this project's intercom mesh — use `list`/`send` to reach same-project peers."). Kept factual, no fabricated relationships.

## 4. Enabler 2 — callback capability + the per-worker credential / 回调能力与 per-worker 凭证

**Worker `--mcp-config` merge.** `core/mcp-config.ts` adds a **`ma-peers`** server to the worker's config alongside the agent's declared `mcp_servers` (same file, merged): `{"ma-peers":{"type":"http","url":"${MA_MCP_URL}/mcp","headers":{"Authorization":"Bearer ${MA_MCP_WORKER_TOKEN}"}}}`. Uses `${VAR}` interpolation (§0 caveat: both env vars MUST be injected — they are, by §3 — else the config fails to parse). The worker's native MCP client then exposes `mcp__ma-peers__spawn_peer` / `send_and_wait` / etc.

**Per-worker token registry (the unforgeable-identity core).** The shared `MA_MCP_TOKEN` (S4) only proves "some caller"; it cannot say **which** worker, so it cannot安全ly drive depth/parent/ownership. So `mcp/auth.ts` gains a **worker-token registry**: when `spawn_peer` mints a peer, it mints a cryptographically-random `MA_MCP_WORKER_TOKEN`, registers `token → { workerSessionId, depth, treeRoot }`, injects it into the worker's env, and **revokes it on the worker's terminal** (hooked into the same `onSessionTerminal` path as quota/ownership release). The `/mcp` auth resolves an incoming Bearer to either (a) the shared `MA_MCP_TOKEN` → an **external/operator** caller (depth 0, no worker identity), or (b) a registered worker token → **that worker's identity** (session id + depth + treeRoot). Attribution then comes from the **resolved** identity, never a client-asserted param — a prompt-injected worker cannot forge a lower depth or a different parent. **Rotation (evaluated, deferred):** `headersHelper` + short-TTL tokens is the rotation-friendly upgrade (auto-re-run on 401/403); S5 ships static per-worker tokens (revoked on terminal) and records `headersHelper` rotation as a follow-up — the exfil blast radius is already bounded by per-worker scope + the A6q quota + tree isolation (§5). **Security posture (S0 §6 risk #3):** a leaked worker token grants control ONLY within that worker's tree (§5), bounded by depth/quota — not global lifecycle control; documented as the mitigation, not ignored.

## 5. Per-tree ownership — the design fork (flagged for review + possible user adjudication) / per-tree 归属

**The tension.** Spec A7c wants a worker to `send_and_wait` a **sibling** through `/mcp`; §6's decisive test has "A `send_and_wait` a sibling B through `/mcp`". But S4's ownership is strict **per-connection** — a worker owns only what it itself spawned, and would be rejected (404) driving a sibling. **Proposed resolution: generalize S4's per-connection ownership into per-TREE ownership.** Every session carries a `tree_root` (the id of the top-of-tree external-client spawn, or itself if directly created); a worker resolved to identity W may drive any session sharing W's `tree_root` (siblings, sub-peers, parent — one cooperating family), and is rejected (404, no leak) across trees. This:
- satisfies A7c (sibling drive) + "report to caller" + "drive sub-peers";
- keeps **cross-tree isolation** (a worker can't touch another client's tree) — the security boundary that matters;
- makes S4's deferred "durable cross-reconnect ownership" fall out (identity is the durable per-worker token, not the ephemeral `mcp-session-id`);
- is bounded by the A6q depth+quota so a tree can't fork-bomb.

`tree_root` rides in `metadata["ma:runtime"]` (Role-4). **Adversarial-review + possible user call:** is per-tree the right scope, or should sibling/parent comms go via **intercom** (the orthogonal mesh path) while `/mcp` stays strict own-subtree-only? (Leaning per-tree for `/mcp` drive + intercom for loose peer chatter; both coexist. Flagged because it widens the S4 isolation model.)

## 6. Enabler 3 (S4 seam completion) — depth goes LIVE / depth 转活

S4 injects `MA_MCP_SPAWN_DEPTH` but it is inert (external clients are depth 0, no callback). S5 makes it live: when a **worker** (resolved identity, depth D) calls `spawn_peer`, the new peer is depth **D+1**, rejected beyond `MA_MCP_MAX_DEPTH` (default 3) — the depth ceiling now fires (A7p). Depth is read from the **resolved worker identity** (server-side registry), NOT a client-supplied param (unforgeable). Per the S4 final-review P4-m3, the depth ceiling is enforced at the single `createSessionInternal`/spawn chokepoint so `/v1` can't reset a chain's depth.

## 7. Enabler 3 — mesh membership (via S3, no new mesh code) / mesh 成员

A7m: because cwd=project (S1) + config-mode=inherit (S3), the worker loads the project's `.claude/` → the intercom plugin registers on SessionStart → the worker appears in `list`, reachable by `send`. **No new mesh code** — it falls out of loading project config. In `isolated`/`allowlist` mode (or a project without intercom), the worker simply isn't a mesh member — the `/mcp` callback path is its comms (honest, documented, A7m). **Optional distinguishing tag** (open-Q): a "spawned-peer" marker in the worker's intercom identity so operators tell mesh members from human sessions — leaning YES via the `CLAUDE_CODE_REMOTE_*` env the worker already carries (intercom `status` can surface it) IF it needs no intercom code change; else deferred (don't reach into the intercom plugin from ma-api). Decide in P-phase.

## 8. Phased implementation (TDD, subagent-driven, pathspec) / 分阶段实施

- **P1 — per-worker token registry + auth resolution.** `mcp/auth.ts` worker-token registry (mint/resolve/revoke, revoke hooked to `onSessionTerminal`); auth resolves Bearer → external | worker-identity. **Tests ($0):** a registered worker token resolves to its identity; an unknown/revoked token → 401; the shared token → operator (depth 0). **+ P1 live confirmation (billed, pre-approved):** a real `claude --mcp-config` with `headers:{Authorization:"Bearer ${MA_MCP_WORKER_TOKEN}"}` connects to `/mcp` and its call is authed as the worker (settles §0-1 live).
- **P2 — identity + callback injection.** `session.ts` env (`MA_MCP_URL`/`MA_MCP_WORKER_TOKEN`/`MA_PARENT_SESSION_ID`) + `core/mcp-config.ts` `ma-peers` merge + the `--append-system-prompt` identity line. **Tests ($0 fake-claude):** the spawned child's env + merged `--mcp-config` carry the right values (assert via captured spawn opts / the written config file); the `${VAR}`-unset-fails-parse caveat is guarded (both vars always injected).
- **P3 — per-tree ownership + live depth.** `tree_root` in `ma:runtime`; ownership checks generalized to tree scope; `spawn_peer` from a resolved worker → depth+1 + parent + tree_root, depth ceiling live. **Tests ($0):** a worker drives a sibling in its tree (allowed) but not a session in another tree (404); depth+1 rejects beyond MAX; parent is honest (null for operator-created).
- **P4 — cross-agent `/mcp` callback E2E ($0 fake-claude tier + gated live).** Fake-claude worker that, on its turn, calls back `mcp__ma-peers__send_and_wait` to a tree sibling → assert the round-trip (the sibling actually replies — cross-agent oracle). 
- **P5 — mesh-join E2E (gated `CCM_LIVE` + redis, pre-approved billed).** Spawn peer A via `/mcp` in a project with intercom; an **independent** session runs a real intercom `list` and asserts A appears; the independent peer `send`s A and asserts A receives it; separately A `send_and_wait`s sibling B through `/mcp`. Oracle = the *other* participant, never A's self-report. (Needs redis up + real claude.)

## 9. Test strategy / 测试策略
Cross-agent, behavior-first ([[intercom-test-discipline]], [[verifying-authoritative-claims]]): the oracle is always the OTHER side (the sibling replies, the mesh `list` shows the worker, an independent peer's `send` arrives) — never the worker's "I'm a peer" self-claim. `$0` fake-claude tiers prove identity-env injection + callback-client wiring + token resolution + tree-ownership + depth. A gated (`CCM_LIVE` + redis) E2E proves a real worker joining the mesh + a real callback turn. Non-regression: S4's `/mcp` suite + the full `bun test` stay green; the shared `MA_MCP_TOKEN` operator path is unchanged.

## 10. Living-doc + ADR on completion / 完成时活文档与 ADR
- [`managed-agents-api/README.md`](../../managed-agents-api/README.md): a "workers as peers" section (identity env, the `ma-peers` callback, per-worker token, per-tree ownership, mesh-via-inherit) + new env rows (`MA_MCP_URL` auto, `MA_MCP_WORKER_TOKEN` per-worker, `MA_PARENT_SESSION_ID`).
- [`rc-bridge/README.md:63`](../../rc-bridge/README.md#L63): the "does NOT register as a neighbors peer" note becomes **conditional** — ma-api cloud workers **can** now join the mesh in inherit mode (annotate; rc-bridge workers remain out unless similarly wired — scope note).
- **ADR-039**: records identity-injection + the per-worker-token callback + per-tree ownership (generalizing ADR-038's per-connection) + mesh-via-config-inheritance; cross-refs ADR-034/035/036/037/038. Flip spec S5 Draft→Accepted with it. This module **retires** the "worker can't be a peer" framing — archive/annotate any doc still asserting it (spec §8).

## 11. Open questions — resolved / 待定项处置
| Spec §7 open-Q | Resolution |
|---|---|
| Identity: env vs env+system-prompt | **Both** (env authoritative, prompt for model-awareness) — §3. |
| Loopback/token for the callback; rotation/scoping | **Per-worker minted token** (registry, revoke on terminal), NOT the shared token — §4. `headersHelper`+short-TTL rotation deferred (blast radius already bounded by scope+quota). |
| Recursion depth / total-peer cap | The now-**live** S4 A6q depth+quota, read from the resolved identity — §6. |
| Distinguishing intercom tag | Leaning YES via the existing `CLAUDE_CODE_REMOTE_*` env if no intercom-code change; else deferred — §7. |
| Isolated-mode workers (no intercom) | **`/mcp`-only comms is enough**, documented — §7 (A7m). |
| **Ownership scope (NEW, from A7c)** | **Per-tree** `/mcp` drive (siblings/parent/sub-peers in one tree, cross-tree isolated), generalizing S4 per-connection — §5. Flagged for adversarial review + possible user adjudication (vs strict-own-subtree + intercom-for-siblings). |

**Not adopted (recorded):** shared-`MA_MCP_TOKEN` for worker callbacks (can't attribute identity → forgeable depth/parent, fails A7h/A7p security); bespoke mesh-registration code in ma-api (A7m says it must fall out of S3 config inheritance, not be hand-rolled); relaxing depth enforcement to a client-supplied param (forgeable).
