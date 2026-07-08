# Spec A — Honor agent `skills` (materialize into the worker config-dir)
# 规格 A —— 兑现 agent `skills`(物化进 worker config-dir)

**Status:** Accepted (implemented; [ADR-040](../decisions/2026-07-08-ma-native-a-skills-materialization.md); commits `2107ff2..f84a7b0`; both arms billed-proven with real claude 2.1.202) · **Part of:** [S0 native-fidelity index](2026-07-05-ma-native-fidelity-index.md) · **Depends on:** S1 (per-session argv), S3 (worker config-dir + `MA_WORKER_CONFIG_MODE`), S2 (reawaken reuses the persistent dir) · **Un-defers:** ADR-036's *"skills are DEFERRED — un-defer as a follow-up"* · **Decision:** [ADR-040](../decisions/2026-07-08-ma-native-a-skills-materialization.md) · **Spike:** [`../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md`](../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md) · **Convention:** bilingual, English first.

> **Spike note (2026-07-08, real claude 2.1.202, billed).** Load-bearing unknowns SETTLED. (1) User-scope skill dir = `$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md` — binary RE (`Zr()=CLAUDE_CONFIG_DIR`; loader reads `join(Zr(),"skills")` as "user") + a billed probe. (2) A headless `claude --print --output-format stream-json` worker with an **isolated** `CLAUDE_CONFIG_DIR` containing a MATERIALIZED skill **loads + invokes it** (`system/init` listed it; the `Skill` tool fired; a file-only nonce surfaced). (3) Bundled skills load config-dir-independently; **anthropic doc skills (xlsx/docx/pptx/pdf) are NOT bundled** — they ship as the `anthropic-agent-skills` marketplace plugin, so an isolated dir lacks them unless materialized.
>
> **Spec-review note (2026-07-08).** This Draft was hardened after an adversarial review (B1/B2/M1–M5 all adopted; see the review report for the full record). The Phase-2 Skills-API wire below is verified DIRECTLY against the local SDK oracle `@anthropic-ai/sdk@0.105.0` (`skills-2025-10-02`), not modeled from prose.

## 1. Goal / 目标

**One line.** The Managed Agents agent object carries `skills` (a REFERENCE array, max 20; captured at [`routes/server.ts:720,833`](../../managed-agents-api/routes/server.ts#L720)) but the cloud backend does NOT honor them (ADR-036 deferred it pending config-dir materialization). **Honor them:** for a cloud worker with a **dedicated config dir (isolated/allowlist)**, resolve each declared skill reference into a real skill directory under `CLAUDE_CONFIG_DIR/skills/<directory>/`, so the spawned `claude` loads and can invoke it. Permissive/opt-in consistent with S3; never a subset. Skills are never faked: where ma materializes (ma-derived isolated/allowlist dir), each unresolvable ref is per-ref surfaced-and-skipped (§4.1.7); where ma does NOT materialize (inherit / operator-supplied `config_dir`), it emits a single blanket not-materialized note (§4.1.2) — two honest surfaces, not one uniform per-ref defer.

**一句话。** MA agent 携带 `skills`(引用数组,max 20),但 cloud 后端不兑现(ADR-036 因需 config-dir 物化推迟)。**兑现它:** 为拥有专属 config-dir(isolated/allowlist)的 cloud worker,把每条声明的技能引用解析成 `CLAUDE_CONFIG_DIR/skills/<directory>/` 下的真实技能目录,让 spawn 的 claude 加载并可调用。与 S3 一致的宽松/opt-in;绝不做子集;不可解析的引用一律 surface、绝不伪造(所有模式)。

**Scope decision (user, 2026-07-08): the FULL path, phased.** Phase 1 = the materialization mechanism + **anthropic** refs (copy `xlsx`/`docx`/`pptx`/`pdf` from a local anthropic-skills library). Phase 2 = a full **Skills API** (`/v1/skills` + versions, wire per the SDK `skills-2025-10-02`) storing custom skill definitions + **custom** refs materialized at spawn. Both types fully honored; delivered in phases, each independently usable.

**Where "honor" holds (review M3).** Materialization requires the worker to have a **dedicated** config dir, which S3 gives ONLY in isolated/allowlist. In the DEFAULT `inherit` mode the worker shares the operator's `~/.claude` — ma MUST NOT mutate that shared state, so agent-declared skills are **surfaced-but-not-materialized** there (the worker still uses whatever skills the operator installed). This is stated up-front, not buried: the headline "honor agent skills" is a property of **isolated/allowlist**; inherit is honest-deferred with an observable note.

## 2. What `skills` carries — the settled wire / `skills` 携带什么 —— 已定线

`skills` on the agent is an array of REFERENCES (NOT inline content), **max 20** (a faithful backend 400s on >20 — review M5, §5 SK8):

```
skills: [
  { type: "anthropic", skill_id: "xlsx" },                          // pre-built doc skill; skill_id = the NAME
  { type: "custom",    skill_id: "skill_abc123", version: "latest" } // org skill from the Skills API
]
```

| Field | anthropic | custom |
|---|---|---|
| `type` | `"anthropic"` | `"custom"` |
| `skill_id` | the skill NAME (`xlsx`/`docx`/`pptx`/`pdf`) | the Skills-API id (`skill_abc123`) |
| `version` | — | `"latest"`, or a **version identifier STRING** (an opaque epoch-timestamp id like `"1759178010641129"` — NOT a plain integer; review B2/minor) |

Agent create uses `managed-agents-2026-04-01`; the Skills API uses `skills-2025-10-02`. Sources: `~/refs/.../MA-tools-skills.md` + the SDK `.d.ts` + the spike.

## 3. Current state (traced) / 现状(已溯源)

- **`skills` is stored + snapshotted but IGNORED.** `AgentObj.skills` / `SessionAgentSnapshot.skills` are `unknown[]` ([`core/types.ts:12,63`](../../managed-agents-api/core/types.ts#L12)); create captures `b?.skills` with **no max-20 validation** ([`routes/server.ts:720`](../../managed-agents-api/routes/server.ts#L720)); snapshot carries `found.skills` ([`:833`](../../managed-agents-api/routes/server.ts#L833)). `spawnCloudWorker` ([`:519-601`](../../managed-agents-api/routes/server.ts#L519)) never reads `agentSnapshot.skills`.
- **There is NO Skills API.** No `/v1/skills` routes; no skill store surface.
- **The config-dir machinery exists (S3).** `resolveWorkerConfigDir` ([`:512-517`](../../managed-agents-api/routes/server.ts#L512)) returns `cfg.config_dir ?? <ma-derived>/worker-config/<claude_session_id>` in isolated/allowlist (undefined in inherit); `cloud-driver/session.ts:137` threads it. The S2 TTL sweep ([`:428`](../../managed-agents-api/routes/server.ts#L428)) rms ONLY the **ma-derived** dir — an operator-supplied `cfg.config_dir` is never swept (review M1).

## 4. Design shape / 设计形态

### 4.1. Materialization mechanism (shared by both types)

A resolver + a **synchronous** writer, invoked at the TOP of `spawnCloudWorker` — the single seam that covers all three spawn sites (create [`:910`], reawaken `--resume` [`:687`], A3f fresh-fallback [`:680`]; review confirmed positive).

1. **Synchronous only (review M2 — load-bearing).** `spawnCloudWorker` and `reawaken` run to `session.start()` **before any `await`** so two concurrent inbounds can't double-spawn. Materialization therefore uses **synchronous fs** (`mkdirSync`/`cpSync`, mirroring `resolveWorkerConfigDir`'s `mkdirSync` at [`:515`](../../managed-agents-api/routes/server.ts#L515)) — never async, or the reawaken pre-await double-spawn guard breaks.
2. **When / where it materializes:**
   - **ma-derived per-session dir** (isolated/allowlist, no operator `config_dir`): materialize into `<configDir>/skills/`. Each session has its OWN dir keyed by `claude_session_id` → no cross-session leak; swept with the transcript by the TTL sweep. This is the primary path.
   - **operator-supplied `cfg.config_dir`** (isolated/allowlist with an explicit dir): a SHARED, un-swept dir across every session on that env → materializing agent skills there leaks foreign skills between agents + races on concurrent spawns (review M1). **Decision (Phase 1): do NOT materialize into an operator-supplied `config_dir`; surface an honest note** ("skills not materialized: operator-supplied config_dir is operator-owned"). The **discriminator** is exactly the one the TTL sweep already uses — `configDir === maDerivedConfigDir(claude_session_id)` ([`server.ts:428`](../../managed-agents-api/routes/server.ts#L428)): equal ⇒ ma-derived (materialize + it's swept); unequal ⇒ operator-supplied (skip + surface). The impl replicates that guard rather than re-inventing it. The operator owns that dir's skills. Un-defer (§8.a) if a per-session-namespaced-within-operator-dir scheme is later wanted — but the loader only scans `<configDir>/skills/`, so true per-session isolation there is not free.
   - **inherit mode** (default): do NOT materialize (would mutate the operator's shared `~/.claude/skills`); **surface** "N skills declared, not materialized in inherit mode (worker uses operator config)" (review M3). SK5 guards the no-mutation.
3. **Directory name = the API `directory`** (review B2/M4). The loader keys a skill on its top-level dir name AND the SKILL.md frontmatter `name` (the SDK models three distinct fields: `skill_id`, `directory` = "top-level directory name extracted from the uploaded files", `name` = "extracted from SKILL.md"). Materialize under `<configDir>/skills/<directory>/` and copy the definition tree verbatim (so its SKILL.md frontmatter `name` is whatever the author wrote — matching is the author's responsibility, we don't rewrite it). For anthropic refs `directory = skill_id` (`xlsx` → `<lib>/xlsx/`).
4. **What = the full tree** (review confirmed: `xlsx/` ships a `scripts/` dir + an 11 KB SKILL.md). Copy the whole skill directory (`SKILL.md` + supporting files), not just SKILL.md (`richest-context-flow`). §8.e caps the copy size/file-count against a runaway tree.
5. **Collisions (review M4).** If two of the agent's refs resolve to the SAME `<directory>` (e.g. anthropic `xlsx` + a custom skill whose `directory` is also `xlsx`), do NOT silently clobber — **surface + skip the collider** (first-wins + an observable note), never last-wins-silently. Cross-source collision with a bundled/plugin/project skill of the same name is claude's own precedence: the binary's `dropShadowedBundledSkills` (`M9t`) drops a `bundled` skill whose name a user-scope skill already claimed, so a user-scope skill is **expected** to shadow a same-named **bundled** one (the agent's declared skill wins) — plugin/project precedence is NOT established by that symbol and remains **pending the §8.c probe** (do not claim it settled here).
6. **Reawaken-safety (review B1).** Re-materialize on EVERY spawn (create + `--resume` + A3f fresh-fallback), idempotently. The property under test is "a spawn that finds the skills dir MISSING re-creates it" — so SK2 **purges `<configDir>/skills/` after create, then reawakens, then asserts re-present** (a create-time-only materialization must FAIL SK2).
7. **Failure = honest + non-blocking + observable (review minor).** An unresolvable ref (unknown anthropic id, missing library, custom id/version absent from the store) is SURFACED via `emit(id, ev)` (an observable `session.error`/warning event — `emit` archives + XADDs independent of the child, callable in `spawnCloudWorker` scope before `session.start()`), then SKIPPED. NOT faked, NOT fatal — other valid skills still materialize + the worker still spawns (S3 honest-deferral). `never-swallow-errors`.

### 4.2. Phase 1 — anthropic refs

- **Source library:** env-pointed `MA_ANTHROPIC_SKILLS_DIR`; default probe chain = the operator's anthropic-agent-skills marketplace path (`~/.claude/plugins/marketplaces/anthropic-agent-skills/skills`), then `~/refs/claude-skills/skills`, else unset → honest-defer (§8.d). `skill_id ∈ {xlsx,docx,pptx,pdf}` → `<lib>/<skill_id>/`; validate the source has a `SKILL.md`; copy the tree to `<configDir>/skills/<skill_id>/`.
- **Runtime caveat (review minor):** the doc skills ship python `scripts/` needing python + libs (e.g. `openpyxl`) in the worker runtime. Phase 1 materializes + proves the skill LOADS + is INVOKED (runtime-independent, un-fakeable); full artifact production (a real .xlsx) is a best-effort environmental extra, called out in SK1 as a separate, runtime-dependent arm.

### 4.3. Phase 2 — the Skills API + custom refs (wire verified vs the SDK `skills-2025-10-02` oracle)

The SDK models a **skill** (metadata, no content) + its **versions** (the content):

- `POST /v1/skills` — `SkillCreateParams` = `{ display_title?, files?: Array<Uploadable> }` — a **multipart file upload**; the initial version's tree ("all files in one top-level dir, a SKILL.md at its root"). Returns `SkillCreateResponse` = `{ id, display_title, latest_version, source ("custom"|"anthropic"), type, created_at, updated_at }` — **NO content field**. `name`/`description` are NOT inputs — they're **extracted from the uploaded SKILL.md** frontmatter.
- `POST /v1/skills/{id}/versions` — `VersionCreateParams` = `{ files?: Array<Uploadable> }`; returns `VersionCreateResponse` = `{ id, version (string), directory ("top-level dir name extracted from the files"), name ("from SKILL.md"), display_title, created_at, … }`.
- `GET /v1/skills`, `GET /v1/skills/{id}`, `DELETE /v1/skills/{id}`; `GET /v1/skills/{id}/versions`, `GET /v1/skills/{id}/versions/{version}`, `DELETE /v1/skills/{id}/versions/{version}`; **version download returns a ZIP** (`download(version) → Response`, `.blob()`).
- **Store:** a new `skills` store surface persisting {skill metadata; per-version {version-id (an epoch-timestamp string), directory, extracted name/description, the file tree}}, restart/reawaken-durable, following `store.ts`'s existing abstraction. `latest_version` tracks the newest version id.
- **Custom-ref materialization:** at spawn, `{type:"custom",skill_id,version?}` → resolve `version` (`"latest"` → the skill's `latest_version`; else the given version-id string) in the store → materialize that version's tree into `<configDir>/skills/<directory>/`. Unknown id/version → §4.1.7 honest-defer.
- **Upload parsing:** ma parses the multipart `files[]`, enforces "one top-level dir + a root SKILL.md", extracts `name`/`description` from the SKILL.md frontmatter, and records `directory`. (§8.b is thus ANSWERED by the oracle — no re-spike.)

### 4.4. Interaction with `allowlist` mode

Skills are not tools, but the built-in **`Skill` tool** must be allowed for the model to invoke a materialized skill, AND a doc skill's `scripts/` need their supporting tools (e.g. **`bash`**) allowed to EXECUTE (review minor). In `allowlist` mode, when skills are materialized, append `Skill` (and document the bash caveat) to the `--allowedTools` grant, parallel to how `mcp__acp-custom__*` / `mcp__ma-peers__*` are appended ([`:560-565`](../../managed-agents-api/routes/server.ts#L560)). §8.c settles this with a billed micro-probe (the spike ran `bypassPermissions`, so allowlist survival is genuinely unverified).

## 5. Acceptance criteria / 验收标准

- **SK1 (live, billed — the keystone).** An agent created WITH a skill declared → its cloud worker INVOKES it in a turn, verified LIVE through ma-api's spawn from the `Skill` tool-use + a **file-only nonce** the skill injects (oracle = the skill firing + the nonce, un-fakeable). Arms: (a) a **custom** ref end-to-end (Phase 2, the primary un-fakeable arm — a text skill carrying a nonce, runtime-independent); (b) an **anthropic** ref LOADS + is invoked (init lists `xlsx`; the `Skill` tool fires for it) — with full .xlsx artifact production as a SEPARATE best-effort runtime-dependent check (review minor).
- **SK2 ($0, review B1).** Given a session whose agent declares skills, after create the (fake-claude) worker's `<configDir>/skills/<directory>/SKILL.md` (+ supporting files) exist with the right content/paths; then **DELETE `<configDir>/skills/`, reawaken, and assert the skills are RE-materialized** (a create-time-only impl must fail this). Anthropic + custom both covered.
- **SK3 ($0).** An unresolvable ref (unknown anthropic id / missing library / custom id|version absent) EMITS an observable warning/error event AND does NOT block the spawn; other valid skills still materialize. No faked skill dir.
- **SK4 ($0, Phase 2).** The Skills API round-trips against the SDK wire: `POST /v1/skills` (multipart files) → `GET` returns metadata with `latest_version`; a version created → `GET .../versions/{v}`; a custom ref to `skill_id@version` materializes THAT version's tree; name/description are extracted from the uploaded SKILL.md (not accepted as inputs). Verified against the SDK `skills-2025-10-02` types (independent oracle).
- **SK5 ($0, review M1/M3).** `inherit` mode does NOT create/mutate the operator's `~/.claude/skills`, AND an operator-supplied `cfg.config_dir` is NOT written with agent skills — both instead EMIT the honest not-materialized note. Isolated/allowlist with the ma-derived dir DO materialize.
- **SK6 (regression).** The S1–S5 suite stays green; an agent with EMPTY `skills` spawns byte-equivalently (no skills dir, no behavior change).
- **SK7 ($0, review M4).** Two agent refs resolving to the SAME `<directory>` → first-wins + an observable collision note; the first skill's tree is intact (no silent clobber).
- **SK8 ($0, review M5).** Agent create with >20 skills is rejected 400 (max-20 fidelity). Note (learn-by-analogy): the analogous agent bounds — `tools` (max 128), `mcp_servers` (max 20) — are ALSO unvalidated today; filling those is a broader fidelity gap OUT of this spec's scope, flagged here so the pattern isn't lost.

## 6. Non-goals / 非目标

- Skill **execution semantics** (claude owns loading/invoking — the spike confirms it; we only materialize).
- Vault/credential injection for skills (filesystem resources, no secrets).
- A skills marketplace/registry UI beyond ref → dir resolution.
- Honoring skills for `bridge`/`codex` backends (cloud-only, mirroring ADR-036).
- True per-session skill isolation WITHIN an operator-supplied shared `config_dir` (§8.a un-defer).

## 7. Test strategy / 测试策略

Tiered like S3/S4/S5. **$0 fake-claude:** SK2/SK3/SK5/SK6/SK7 assert the materialized filesystem (layout, content, supporting files, purge-then-reawaken re-materialization, honest-skip, inherit/operator-dir no-op, byte-equivalent empty, collision) against a fake worker; SK4/SK8 the Skills-API + validation. **Billed `CCM_LIVE`:** SK1 spawns a REAL claude peer through ma-api (reuse the isolated-clean-config-dir + env-auth pattern from `mcp-face.live.test.ts`). **Wire honesty:** Skills-API shapes verified vs the SDK `skills-2025-10-02` `.d.ts` (independent oracle — never self-consistent encode↔decode; the `intercom-test-discipline` skill). **Sweep:** grep all surfaces for `skills` (the `intercom-sweep` skill) — types, snapshot, both spawn paths, reawaken, TTL sweep, create validation, README, ADR-036 annotation.

## 8. Open questions (for the plan) / 待定(留给 plan)

- **8.a (PARTIALLY un-deferred by plan W / W3, 2026-07-08).** Module A honest-deferred materializing into an operator-supplied `config_dir`; **W3 now DOES materialize there, leak-free via an ma-managed manifest + a `sharedByLivePeer` skip-sweep guard (never deletes a concurrent peer's live skill)** — see [ADR-040 §deviations #3](../decisions/2026-07-08-ma-native-a-skills-materialization.md). Still-open: true per-session skill ISOLATION within one shared operator dir (the loader only scans `<configDir>/skills/`, so two concurrent different agents share one skills namespace — recommend the ma-derived default or a per-agent `config_dir`). **Operational consequence (skill-bleed, not just a disk leak):** while a `config_dir` is shared, the `sharedByLivePeer` gate skips the stale-sweep, so undeclared stale skill dirs LINGER and are LOADED by every peer scanning `<configDir>/skills/*` — a session can thus see skills it did not declare; a perpetually-busy shared dir never self-heals (the sweep only runs on a later UNSHARED pass). This is the operator's explicit tradeoff for choosing a shared dir. The §4.1.2/SK5 "operator-dir is NOT written" text below reflects module A's original decision, superseded by W3.
- **8.b — ANSWERED (no longer open).** The Skills-API create-body is the SDK multipart `files[]` upload (§4.3); resolved by the SDK oracle, no re-spike.
- **8.c (billed micro-probe at plan/exec).** Does the built-in `Skill` tool (and a doc skill's `bash`) survive a narrow `--allowedTools`? Widen the probe to "Skill + the skill's supporting tools." Determines the allowlist grant (§4.4).
- **8.d.** Anthropic-skills library default: the probe chain in §4.2 (marketplace path → `~/refs/claude-skills` → honest-defer). Confirm the marketplace path is stable across operator setups or require `MA_ANTHROPIC_SKILLS_DIR`.
- **8.e.** Supporting-file copy bound (a runaway skill tree): cap size/file-count on copy; plan picks a sane default.

## 9. Living-doc touch on completion / 完成时活文档回写

On completion: write **ADR-040** (materialization decision + the recovered `skills` wire + the config-dir contract + the Skills-API surface + honest scope: inherit/operator-dir deferral, Phase split); flip this spec to **Accepted**; update [`managed-agents-api/README.md`](../../managed-agents-api/README.md) (S3 "skills remain deferred" → honored in isolated/allowlist); **un-annotate ADR-036's "skills DEFERRED"** ("un-deferred by ADR-040"); update the S0 index + the handover roadmap ([`../plans/2026-07-07-ma-native-handover.md`](../plans/2026-07-07-ma-native-handover.md) §8 "A" row → done).
