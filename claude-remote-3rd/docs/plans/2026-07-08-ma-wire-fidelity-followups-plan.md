# Plan — W: ma-api wire-fidelity follow-ups (session.error shape · list page-cursor · operator config_dir skills)
# 计划 —— W:ma-api wire 保真度补全（session.error 形状 · list 分页 cursor · operator config_dir 技能）

**Context:** the three systemic follow-ups recorded in [ADR-040 §deviations](../decisions/2026-07-08-ma-native-a-skills-materialization.md) + spec A §8.a, which the user directed be fully fixed (2026-07-08). · **Execution:** subagent-driven (fresh implementer per item + task reviewer + whole-branch closeout). · **Convention:** bilingual, English first.

All paths under [`managed-agents-api/`](../../managed-agents-api/). Shared-worktree git: **pathspec-only** (`git add -- <paths>`, `-m` before `--`); a peer is concurrently active. `bun test` (in `managed-agents-api/`) green before each commit (baseline: 396 pass / 22 skip / 0 fail).

## Settled facts (verified against the SDK `.d.ts` — do NOT re-derive)

- **`session.error` SDK shape** (`node_modules/@anthropic-ai/sdk/resources/beta/sessions/events.d.ts:673`): `BetaManagedAgentsSessionErrorEvent = { id, error: <union>, processed_at, type:"session.error" }`. The `error` union's fallback = `BetaManagedAgentsUnknownError = { message, retry_status, type:"unknown_error" }`; `retry_status ∈ { {type:"retrying"} | {type:"exhausted"} | {type:"terminal"} }` (all "error-and-session-affecting" semantics — there is NO informational variant).
- **Every managed-agents list resource uses `PageCursor`** (`core/pagination.d.ts:97`): `PageCursorResponse<Item> = { data: Item[], next_page: string | null }` + `PageCursorParams = { limit?, page?: string }`. NOT `has_more/first_id/last_id` (that's the separate `Page` class — the earlier whole-branch note conflated them). Confirmed for sessions (`sessions.d.ts:91`), events (`events.d.ts:82`), resources (`resources.d.ts:81`), skills (`skills.d.ts`). The `page` param is an OPAQUE cursor token the client echoes from the prior `next_page`.
- **The existing `paging()` helper** (`routes/server.ts:78`) parses `?limit` + `?page` as a NUMBER offset — so an offset-encoded `next_page` string round-trips through it unchanged.
- **User decision (2026-07-08):** genuine failures → SDK-faithful `session.error`; INFORMATIONAL notes (skills notes AND any session.error site whose session CONTINUES) → a distinct **ma-specific `session.notice`** event type (honest, documented deviation like the existing ma-specific `session.reawaken_fresh` at `server.ts:748`), because `retry_status` has NO informational variant — forcing an informational note into `terminal`/`exhausted`/`retrying` would falsely signal the session is impaired/ending. (`session.notice` generalizes the informational channel to cover both skills notes and the codex gate-expired notice; supersedes the interim "session.skill_note" name that only covered skills.)

---

## W1 — `session.error` SDK-faithful (genuine errors only) + informational notes → `session.notice`

### Impl
1. **Classify each of the 5 current `session.error` emit sites by what the session does NEXT** (the honest discriminator — check the immediately-following emit): if the session TERMINATES/fails → a genuine `session.error`; if it emits `session.status_running` / CONTINUES → it is INFORMATIONAL → `session.notice`, NOT session.error.
   - **Genuine errors → SDK `error:{}` wrapper:** `cloud-driver/translate.ts:36` (claude result error — verify: terminal?), `codex-driver/translate.ts:33` (codex error — terminal), `cloud-driver/session.ts:391` (`emitError`/worker fail — terminal). New shape: `{ type:"session.error", error:{ type:"unknown_error", message, retry_status:{ type:"terminal" } } }` (id/processed_at stamped downstream as today). Use `retry_status:{type:"exhausted"|"retrying"}` ONLY if a site is genuinely retry-blocked-but-not-yet-dead; default `terminal` for a hard failure.
   - **Informational → `session.notice`:** `codex-driver/index.ts:88` (gate-expired safe-default — the very next line `:89` emits `session.status_running`, the session LIVES → a `session.error{retry_status}` would LIE). Emit `{ id, type:"session.notice", notice:<category>, message?, detail?, processed_at }`.
   - **RECORD-NOT-ADOPTED:** "keep the codex gate-expired site as `session.error{unknown_error, exhausted/terminal}`" is REJECTED — a session that emits `status_running` must not carry a `session.error` with any `retry_status` (all three values lie for a living session).
2. **Two shared helpers** (single source of truth, stop the bare-shape drift recurring): `sessionError(message, retry?: "terminal"|"exhausted"|"retrying")` (default `terminal`) → the SDK wrapper; `sessionNotice(notice, opts?)` → the ma-specific informational event.
3. **skills notes → `session.notice`** (`routes/server.ts:609` `skillNote` closure): `{ id: ids("sevt"), type:"session.notice", notice:"skill", reason, detail?, processed_at }` (or fold `reason` into the notice payload). Update ADR-040 §deviations #1 to reflect the split (this task RESOLVES it).
4. **Update the breaking `.message` readers (named — do NOT rely on grep alone):** `test/codex-translate.test.ts:20` byte-pins the bare `{type:"session.error", message:"boom"}` → update to `error.message`. `test/skills.live.test.ts:153,280` filter `type==="session.error"` + read `.message` → switch to `type==="session.notice"` for skills + `.error.message` for genuine errors. **These two live-test readers are `CCM_LIVE`-gated → a $0 run won't catch a stale `.message` read (it'd log `undefined`)** — fix them explicitly. Then grep for any OTHER `.message` reader on session.error (relays/SSE/translate) and update.

### Tests
- **SDK-client event oracle (the gate item #1 waited on):** emit a genuine `session.error`, fetch the event stream through the real `@anthropic-ai/sdk` and assert it DESERIALIZES as `BetaManagedAgentsSessionErrorEvent` with `error.type:"unknown_error"` + a valid `retry_status`. True independent oracle.
- `session.notice` is ma-specific (not in the SDK union) → assert its shape directly + that it is NOT emitted as `session.error`; assert the codex gate-expired path emits `session.notice` THEN `session.status_running` (session lives).
- Update SK3/SK5 (`test/skills-spawn-wire.test.ts`) to assert `type:"session.notice"`.
- **Note (conscious choice):** `sessionNotice`→`emit()` archives but does NOT manually SSE-fan-out like `reawaken_fresh` (`server.ts:748`) — a notice during a live-subscriber reawaken is replay-only (consistent with the documented N5 behavior; tests assert the archived log).
- **Commit:** `fix(ma-api): session.error SDK error{} wrapper for genuine errors + session.notice for informational notes (skills + codex gate)`.

---

## W2 — all list routes → SDK `PageCursor { data, next_page }` + real auto-pagination oracle

### Impl
Convert the **EXACTLY FIVE GET list routes** (enumerated — do NOT grep for `{ data: }`, which over-captures non-list endpoints) to `{ data, next_page: string | null }` (was bare `{ data }`):
- `GET /v1/agents` (`routes/server.ts:1246`), `GET /v1/sessions` (`:1275`), `GET /v1/sessions/{id}/events` (`:1392`), `GET /v1/skills` (`:1418`), `GET /v1/skills/{id}/versions` (`:1460`).
- **EXCLUDE** the POST `/v1/sessions/{id}/events` turn-echo (`:1387` `{data:echoedEvents}` — a synchronous send-events RESPONSE, NOT a paginated list; shaping it would be a FRESH deviation) and the MCP turn echo. Leave those untouched.
- `next_page` = an opaque cursor the client echoes as `?page=`. Encoding: the next page index as a string. **Heuristic (pin this — no store `total` needed):** emit `next_page = String(page + 1)` when the returned slice length === `limit` (a full page ⇒ maybe more), else `null`. This is infinite-loop-proof: the SDK `PageCursor` stops on `next_page===null` OR an empty page (`pagination.mjs` `hasNextPage()` returns false on `!items.length`), so an over-emitted `next_page` at an exact-multiple boundary costs at most one wasted fetch. A shared `listEnvelope(items, page, limit)` helper computes `next_page` identically everywhere.
- **`GET /v1/skills/{id}/versions` (`:1460`) is NOT paged today** — it `listSkillVersions(...).map(versionWire)` returns ALL versions with no `paging()` call. W2 must ADD `paging()` + slicing there, not just wrap the envelope.
- **`/v1/agents` is an ma-only list** — the SDK has NO `client.beta.agents.list()` (`agents.d.ts` is a stub, no `PageCursor`), so `/v1/agents` is shaped `{data,next_page}` for INTERNAL CONSISTENCY, not SDK-verified. Note this; don't claim SDK fidelity for it.

### Tests
- **Real SDK-client auto-pagination oracle — run against `sessions` AND `skills`** (both HAVE an SDK `PageCursor`; NOT agents, which has no SDK list): create > `limit` items (e.g. 3 skills, `limit:2`), `for await (const x of client.beta.skills.list({ limit: 2 }))` and assert ALL items are yielded across multiple pages (proves the `next_page`→`?page` cursor round-trips through the real SDK paginator).
- `next_page` is `null` on the last/only page; the versions route now pages correctly.
- **Commit:** `fix(ma-api): 5 GET list routes return SDK PageCursor {data,next_page} + auto-pagination oracle (sessions/skills)`.

---

## W3 — allow operator-supplied `cfg.config_dir` skills materialization (leak-free via an ma-managed manifest)

### Impl
Today materialization is gated on `isMaDerived` (ma's own per-session dir) — an operator-supplied `cfg.config_dir` is skipped + noted (spec §4.1.2, the M1 deferral). Un-defer it: materialize into ANY dedicated config dir (isolated/allowlist, i.e. `configDir != null`), keeping ONLY `inherit` (configDir undefined) as no-materialize (never mutate the operator's global `~/.claude`).

**Leak prevention (the reason it was deferred — a shared operator dir leaks foreign skills between agents + is never swept):** maintain a manifest `<configDir>/skills/.ma-managed.json` = the list of skill `<directory>` names ma has written into this dir. In `materializeSkills`, when writing into a dir, BEFORE materializing the current declared set:
1. Read the manifest (absent/corrupt → treat as empty; never throw).
2. `rmSync` any manifest-listed dir NOT in the current declared set (removes stale/foreign ma-written skills from a prior/different agent) — each name RE-sanitized via `sanitizeSkillDir` before rm (never rm outside `<configDir>/skills/`, never touch a NON-manifest dir = the operator's own skills stay untouched).
3. Materialize the current set (existing guards).
4. Rewrite the manifest = the current successfully-materialized set.
This makes an operator `config_dir` correct for sequential reuse + same-agent reawaken. The ma-derived per-session dir path is unaffected (its manifest just equals its own set). **Keep it synchronous AND never-throw ACROSS ALL fs ops** (`materializeSkills` runs at the top of `spawnCloudWorker` BEFORE any await — the double-spawn guard): wrap the manifest read, the stale-dir `rmSync` (EBUSY/EPERM), the materialize writes, AND the manifest write each in its own try/catch → an honest `session.notice` (reason `skill-manifest-*`/`skill-write-failed`) + continue; NEVER let a manifest fs throw bubble into the spawn. Write the manifest ATOMICALLY (write a temp file + `renameSync`, sync) so a torn/concurrent write can't corrupt it.

**Residual (document, don't silently accept):** two DIFFERENT agents spawning CONCURRENTLY into the SAME operator `config_dir` race on the shared `<dir>/skills/` namespace (a genuine materialize-vs-load TOCTOU — last spawn wins). Inherent to the operator explicitly choosing a shared dir (the loader only scans `<configDir>/skills/`). Document in ADR-040: recommend the ma-derived default or a per-agent `config_dir` for true isolation. (Do NOT serialize via the lock in this task — note it as a future option.)

### Tests
- Operator `config_dir` (a dir ≠ the ma-derived path) NOW materializes the agent's skills (SK5's operator-dir arm flips from "not written" to "written").
- **Leak-free sequential reuse:** agent A (skillX) spawns into operator dir → `<dir>/skills/skillX` + manifest `[skillX]`. Then agent B (skillY) spawns into the SAME dir → `skillX` is REMOVED (was ma-managed, not in B's set), `skillY` written, manifest `[skillY]`. A pre-existing NON-ma dir the operator placed in `<dir>/skills/operator-own/` SURVIVES (not manifest-listed).
- inherit mode unchanged (still no-materialize + a `session.notice`).
- Manifest safety: a manifest containing a traversal/`..`/control-char name → sanitized, never rm outside `<dir>/skills/`.
- reawaken re-materializes for the operator-dir case too (extend the SK2 pattern).
- **Commit:** `feat(ma-api): materialize skills into operator-supplied config_dir, leak-free via ma-managed manifest`.

---

## Closeout
1. **Whole-branch adversarial review** of the merged W1+W2+W3 state (cross-cutting: no session.error consumer left reading `.message`; every list route consistent; the manifest can't rm outside `<dir>/skills/`; SK1–SK8 + the new oracles still green).
2. **Update ADR-040 §deviations**: mark #1 (session.error) + #2 (page-cursor) RESOLVED-by-plan-W (with the split rationale for #1); update spec A §8.a (operator-dir un-deferred, concurrent-share residual documented); note W in the S0 index + handover roadmap.
3. `bun test` green; billed SK1 arms unaffected (no re-run needed unless the event shape touched them — verify the live tests still parse).

## Disciplines (same as module A)
- spec/plan reviewed → subagent-driven exec (fresh implementer per item + task reviewer + whole-branch closeout), independent adversarial review + two-sided closure at every boundary.
- Judging axis: long-term-correctness, never-minimal, honest-over-uniform (W1 retry_status), Role-4 (session.notice is an acknowledged ma-specific type; no SessionStatus change), independent oracles (real SDK client, never self-consistent), never-throw + path-safety preserved (W3 manifest).
