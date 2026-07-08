# Plan — A: honor agent `skills` (config-dir materialization)
# 计划 —— A:兑现 agent `skills`(config-dir 物化)

**Spec:** [`../specs/2026-07-08-ma-native-a-honor-skills.md`](../specs/2026-07-08-ma-native-a-honor-skills.md) (Accepted-after-review) · **Spike:** [`../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md`](../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md) · **ADR:** ADR-040 (on completion) · **Execution:** subagent-driven (fresh implementer per task + task reviewer + final whole-branch review) · **Convention:** bilingual, English first.

All paths under [`managed-agents-api/`](../../managed-agents-api/). Shared-worktree git: **pathspec-only** commits (`git add -- <paths>`, `-m` before `--`), never `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit's staged set with `git diff --cached --name-status`.

## Settled facts the plan builds on (do NOT re-derive)

- **Materialization target:** `<configDir>/skills/<directory>/` (the user-scope dir claude's loader scans; billed-confirmed). Copy the WHOLE tree (SKILL.md + supporting files).
- **Seam:** the TOP of `spawnCloudWorker` ([`routes/server.ts:519-601`](../../managed-agents-api/routes/server.ts#L519)) — the single fn called from create ([`:910`](../../managed-agents-api/routes/server.ts#L910)), reawaken `--resume` ([`:687`](../../managed-agents-api/routes/server.ts#L687)), and the A3f fresh-fallback ([`:680`](../../managed-agents-api/routes/server.ts#L680)). Covering it there covers all three paths.
- **SYNCHRONOUS fs only** (`mkdirSync`/`cpSync`) — `spawnCloudWorker`/`reawaken` run to `session.start()` before any `await` (double-spawn guard). Async fs breaks it.
- **Materialize ONLY into the ma-derived per-session dir.** Discriminator (mirror the TTL sweep guard [`:428`](../../managed-agents-api/routes/server.ts#L428)): materialize iff `configDir === maDerivedConfigDir(claude_session_id)`. `maDerivedConfigDir` is ALREADY a `buildServer`-scope const ([`:400`](../../managed-agents-api/routes/server.ts#L400)), a sibling of `spawnCloudWorker` — just CALL it, no lift/refactor (review N1). inherit (`configDir===undefined`) and operator-supplied `cfg.config_dir` (`configDir !== maDerived`) → do NOT write; emit the honest not-materialized note.
- **Skill invocation needs no allowlist grant** (§8.c billed: the built-in `Skill` tool fires under a narrow `--allowedTools` even when omitted). Appending `Skill` to the allowlist grant is optional/defensive. The doc-skill `bash`-execution caveat is documented, not auto-granted.
- **Skills API wire** (SDK `skills-2025-10-02`, verified): `POST /v1/skills` = multipart `files[]` (SKILL.md at the tree root) → content-free `SkillCreateResponse` (`id/display_title/latest_version/source/type/timestamps`); content lives on **versions** (`POST /v1/skills/{id}/versions` = `files[]` → `VersionCreateResponse{version(string),directory,name,…}`); `name`/`description` EXTRACTED from the SKILL.md frontmatter (not inputs); download → ZIP blob.
- **Honest-defer surface = `session.error`** (review J1 — the spec §4.1.7 decided this; it's the SDK's real non-blocking error channel). **Payload = the codebase-consistent bare shape `{ id, type:"session.error", message, processed_at }`** — matching ALL four existing emitters (`cloud-driver/translate.ts:36`, `codex-driver/translate.ts:33`, `codex-driver/index.ts:88`, `cloud-driver/session.ts:391`), NOT a bespoke `session.skill_note` and NOT a made-up `error:{type:"skills"}` variant. The structured reason (`skills-not-materialized` / `skill-unresolved` / `skill-collision` + detail) goes INTO the `message` string. **Known deviation (record in ADR-040):** the bare `{type,message}` shape is itself SDK-non-conformant vs `BetaManagedAgentsSessionErrorEvent` (which wraps `error:{type: unknown_error|…, message, retry_status}`) — but ALL existing sites share this deviation, so matching them keeps the event surface CONSISTENT; making skills alone SDK-faithful would create an in-codebase hybrid. Fixing all five sites to the SDK `error{}` wrapper together is a follow-up (ADR-040 §deviations). `emit(id, ev)` ([`:611`](../../managed-agents-api/routes/server.ts#L611)) archives + XADDs but does NOT itself fan out to local SSE (that's `sinkFor`'s loop [`:627`](../../managed-agents-api/routes/server.ts#L627)); at create-time there are no subscribers yet, so the note is observable via the durable event log / `GET /events` — tests assert against the ARCHIVED log, not a live push (review N5).
- **Route dispatch:** `p.match(/^\/v1\/…$/)` on `url.pathname` (see [`:1142-1300`](../../managed-agents-api/routes/server.ts#L1142)); Bun `req.formData()` for multipart.
- **Store:** the `Store` class ([`core/store.ts:23`](../../managed-agents-api/core/store.ts#L23)) with sqlite `upsert` + in-mem Map mirror + a `:memory:` mode; mirror `putAgent/getAgent` for skills.

## TDD discipline (every task)

Write the failing test FIRST (behavior/filesystem/wire oracle, never a self-consistent encode↔decode; template-text byte-pinning forbidden — the `intercom-test-discipline` skill). `$0` fake-claude tier for filesystem/API/validation; `CCM_LIVE` billed tier for SK1. Run `bun test` in `managed-agents-api/` — green before commit. Reuse the isolated-clean-config-dir + env-auth harness from `test/mcp-face.live.test.ts` for billed tests.

---

## Phase 1 — materialization mechanism + anthropic refs

### Task 1.1 — max-20 validation + a `skills` ref-parse module
- **New `core/skills.ts`:** pure helpers — `parseSkillRefs(raw: unknown[]): { anthropic: {skill_id}[]; custom: {skill_id, version?}[]; invalid: unknown[] }` (classify by `type`, tolerate junk into `invalid`); a `SkillRef` type. No fs yet.
- **Max-20:** put the `skills.length > 20` → 400 `invalid_request_error` check INSIDE `mintAgent` ([`:706`](../../managed-agents-api/routes/server.ts#L706)) — the SHARED mint path reused by BOTH the `/v1/agents` route AND the MCP `create_agent`/`spawn_peer` tools (review J2 — a route-only check lets an MCP peer declaring 25 skills bypass it). `mintAgent` currently returns `AgentObj`; give it a way to signal the 400 (throw a typed error the callers map, or return a discriminated result) so both surfaces reject uniformly. **Tests:** SK8 (>20 → 400 via BOTH the /v1 route AND the MCP create path; ≤20 ok); `parseSkillRefs` classification.
- **Commit:** `feat(ma-api): skills ref-parse + max-20 agent-create validation`.

### Task 1.2 — the materialization resolver + synchronous writer (anthropic arm)
- **In `core/skills.ts`:** `materializeSkills({ configDir, isMaDerived, refs, resolveAnthropic, resolveCustom, onNote }): void` — SYNCHRONOUS. Logic:
  - if `!configDir || !isMaDerived` → `onNote("skills-not-materialized", {mode, count})`; return (SK5).
  - else, for each ref (in declared order): resolve to a source dir; if unresolved → `onNote("skill-unresolved", {ref})` + skip (SK3); compute target `<configDir>/skills/<directory>/`; **collision** (target already written this pass) → `onNote("skill-collision", {directory})` + skip (SK7, first-wins); else **pre-scan** the source tree (recursive `readdirSync`+`statSync`) against the `MA_SKILL_MAX_FILES`/`MA_SKILL_MAX_BYTES` cap (§8.e) — breach → note + skip; else `mkdirSync(recursive)` + `cpSync(src, target, {recursive})`. NB `cpSync` has NO built-in cap — the bound is the explicit pre-scan, not a cpSync option (review N2).
  - **Clear-before-write:** rm any pre-existing `<configDir>/skills/<directory>/` that THIS pass owns before copy (idempotent re-materialization; but do NOT rm dirs from other sources — only the agent's declared set).
- **`resolveAnthropic(skill_id)`:** the §4.2 probe chain — `MA_ANTHROPIC_SKILLS_DIR` → the marketplace path → `~/refs/claude-skills/skills` → undefined; validate `<lib>/<skill_id>/SKILL.md` exists.
- **Tests ($0, fake fs):** anthropic ref → tree copied with SKILL.md + supporting files; unknown id → note + skip, spawn continues; missing library → note; collision (two refs same dir) → first-wins + note (SK7); copy bound breach → note + skip.
- **Commit:** `feat(ma-api): synchronous skills materialization (anthropic refs, honest-defer, collision guard)`.

### Task 1.3 — wire into `spawnCloudWorker` (create + both reawaken paths)
- **In `spawnCloudWorker` (top, before `session.start()`):** compute `isMaDerived = configDir != null && configDir === maDerivedConfigDir(claudeSessionId)` (`maDerivedConfigDir` is ALREADY in enclosing `buildServer` scope at [`:400`](../../managed-agents-api/routes/server.ts#L400) — just call it, review N1); call `materializeSkills({ configDir, isMaDerived, refs: parseSkillRefs(agentSnapshot.skills), resolveAnthropic, resolveCustom: /* Phase 2 */ undefined, onNote: (reason, d) => { emit(id, { id: ids("sevt"), type: "session.error", message: `skills: ${reason}${d ? " " + JSON.stringify(d) : ""}`, processed_at: now() }); } })` — the honest surface is the **bare `session.error`** shape matching the existing emitters (review J1; see "Settled facts"), NOT a bespoke type and NOT a fake `error{}` variant. Phase 1: `resolveCustom` unset → custom refs note reason `custom-skill-deferred-phase-2` (honest interim).
- **Tests ($0):** SK2 (create writes the dir; then rm `<configDir>/skills/`; reawaken via the hibernate→inbound path; assert re-materialized — a create-only impl FAILS); SK5 (inherit: no dir under the server config, a note emitted; operator-`config_dir`: no write, a note); SK6 (empty `skills` → byte-equivalent, no dir, no note-of-substance).
- **Commit:** `feat(ma-api): materialize agent skills at spawn (create + reawaken, ma-derived dir only)`.

### Task 1.4 — billed SK1 anthropic arm (load + invoke through ma-api)
- **`test/skills.live.test.ts` (CCM_LIVE):** create an agent declaring `{type:"anthropic",skill_id:"xlsx"}`, isolated mode + clean ma-derived dir; spawn through ma-api; drive a turn that should invoke `xlsx`; assert the worker's `init` lists `xlsx` AND the `Skill` tool fires for it (load+invoke arm — runtime-independent). A SEPARATE best-effort assertion attempts real .xlsx production (runtime-dependent; skip-with-note if python/openpyxl absent).
- **Commit:** `test(ma-api): billed SK1 anthropic arm — worker loads+invokes a materialized skill`.

**Phase 1 gate:** anthropic skills honored end-to-end; suite green; SK2/SK3/SK5/SK6/SK7/SK8 pass. Independent task-reviewer sign-off before Phase 2.

---

## Phase 2 — the Skills API + custom refs

### Task 2.1 — skills store + multipart-upload parse + frontmatter extraction
- **New `core/skills-store.ts`** (or extend `Store`): persist `{ id, display_title, source:"custom", latest_version, created_at, updated_at, versions: Map<version, { version, directory, name, description, files: {relPath, bytes}[] }> }`; sqlite-backed like agents, `:memory:` for tests. Methods: `putSkill/getSkill/listSkills/deleteSkill/addVersion/getVersion/listVersions/deleteVersion`.
- **Multipart parse helper:** from `req.formData()` `files[]` → enforce "one top-level dir + a root SKILL.md"; parse the SKILL.md frontmatter → `name`/`description`; record `directory` (the top-level dir name). Reject malformed → 400.
- **Tests ($0):** store round-trip; upload parse (valid tree; missing SKILL.md → 400; multi-top-dir → 400; frontmatter extraction).
- **Commit:** `feat(ma-api): skills store + multipart upload parse (frontmatter-extracted name/directory)`.

### Task 2.2 — `/v1/skills` routes (CRUD + versions)
- **Routes** (mirror the `p.match` dispatch): `POST /v1/skills` (create — multipart, mints version-1), `GET /v1/skills`, `GET /v1/skills/{id}`, `DELETE /v1/skills/{id}`, `POST /v1/skills/{id}/versions`, `GET /v1/skills/{id}/versions`, `GET /v1/skills/{id}/versions/{version}`, `DELETE /v1/skills/{id}/versions/{version}`. Response shapes EXACTLY per the SDK `skills-2025-10-02` (content-free skill object; version carries `version/directory/name`); the `GET .../versions/{version}` download returns the tree as a **ZIP** — Bun has no built-in zip-CREATE, so add a small zip dep (e.g. `fflate` — pure JS, or a maintained equivalent; pick latest stable) named NOW so it's not discovered mid-task (review N4). ZIP is off the materialization hot path (materialization reads the store tree directly), only the download route needs it.
- **Tests ($0, SK4) — real SDK client as the oracle (review N3):** point the actual `@anthropic-ai/sdk` `beta.skills` client at ma's server (baseURL override) and assert it **deserializes** a create→get→add-version→get-version→list round-trip without shape errors + `latest_version` tracks + delete — a TRUE independent oracle (the SDK's own parsing), NOT hand-written field asserts (which degenerate into self-consistency — the `self-consistent-needs-independent-oracle` discipline).
- **Commit:** `feat(ma-api): /v1/skills CRUD + versions (skills-2025-10-02 wire)`.

### Task 2.3 — custom-ref materialization (store lookup + version resolve)
- **`resolveCustom(skill_id, version)`** in `core/skills.ts`: look up the skill in the store; resolve `version` (`"latest"` → `latest_version`; else the given version-id) → materialize that version's tree into `<configDir>/skills/<directory>/`; unknown id/version → undefined (→ honest-defer). Wire `resolveCustom` into the `spawnCloudWorker` `materializeSkills` call (replacing the Phase-1 interim note).
- **Tests ($0):** custom ref → correct version's tree materialized; `latest` resolves to newest; unknown id/version → note + skip; SK2 re-materialization covers custom too.
- **Commit:** `feat(ma-api): materialize custom skill refs from the skills store at spawn`.

### Task 2.4 — billed SK1 custom arm (end-to-end through ma-api)
- **In `test/skills.live.test.ts` (CCM_LIVE):** `POST /v1/skills` a text skill whose SKILL.md carries a per-run nonce; create an agent referencing `{type:"custom",skill_id,version:"latest"}`; spawn isolated; drive a turn; assert the `Skill` tool fires AND the file-only nonce surfaces (un-fakeable, runtime-independent — the primary SK1 keystone).
- **Commit:** `test(ma-api): billed SK1 custom arm — end-to-end skills-API→spawn→invoke`.

**Phase 2 gate:** custom skills honored end-to-end via the Skills API; suite green; SK4 passes. Task-reviewer sign-off.

---

## Closeout (after both phases green)

1. **Whole-branch adversarial review** (merged state): cross-cutting sweep — grep all `skills` surfaces (types, snapshot, both spawn paths, reawaken, TTL sweep, routes, store, create validation); integration seams; commit-claims-vs-code; the `intercom-sweep` skill. Two-sided closure with the reviewer.
2. **ADR-040** — `docs/decisions/2026-07-08-ma-native-a-skills-materialization.md`: the materialization decision, the recovered wire (refs + Skills-API), the config-dir contract (ma-derived-only), honest scope (inherit/operator-dir deferral, phases), the billed evidence (SK1 + §8.c), AND a **§deviations** note that the honest-defer + all existing `session.error` emitters use the bare `{type,message}` shape, an acknowledged SDK-non-conformance vs `BetaManagedAgentsSessionErrorEvent`'s `error{type,message,retry_status}` wrapper — a systemic follow-up to fix all five sites together (un-defer: when the event stream gets an SDK-deserialization oracle).
3. **Living docs:** flip the spec to Accepted; update `managed-agents-api/README.md` (skills honored in isolated/allowlist); **un-annotate ADR-036's "skills DEFERRED"** ("un-deferred by ADR-040"); update the S0 index + the handover roadmap ([`2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) §8 "A" row → done).
4. **Distill lessons** (memory/skills) at the boundary if any reusable pattern emerged.

## Risks / open

- **8.d** (anthropic lib path stability) — Task 1.2 probe chain + `MA_ANTHROPIC_SKILLS_DIR` override; honest-defer if none. **8.e** (copy bound) — Task 1.2 caps. Both resolved in-plan.
- **Multipart in Bun** — `req.formData()` is supported; Task 2.1 validates against the real SDK client shape early (fail fast if the wire diverges).
- **Custom arm runtime** — the billed SK1 custom arm uses a TEXT skill (no scripts) → runtime-independent, the un-fakeable keystone; the anthropic doc-skill artifact arm is best-effort.
