# Kickoff — A: honor agent `skills` (materialize into the worker config-dir)
# 开工 —— A:兑现 agent `skills`(物化进 worker config-dir)

Copy into a fresh session. This is a **proper module** (not a small fix) — it has a load-bearing wire unknown, so run the full **spec-plan-exec-workflow starting from a SPIKE**, mirroring how S1–S5 were built. The S0–S5 stack is complete + on `main`; this is the ADR-036-recorded "skills DEFERRED — un-defer as a follow-up" item.

## Goal
The Managed Agents **agent object carries `skills`** (`core/types.ts:12,63`; captured at `routes/server.ts:720,833`) but ma-api **does NOT honor them** — ADR-036 deferred skills because they need **config-dir materialization**. Honor them: for a cloud worker, materialize the agent's declared skills as files in the worker's `CLAUDE_CONFIG_DIR` so the spawned `claude` loads + can use them. Permissive/opt-in consistent with S3.

## Two load-bearing unknowns — my investigation (2026-07-08)

**Unknown #1 — what the Managed Agents `skills` field CARRIES. ✅ SETTLED (authoritative — refs at `~/refs/claude-code-2.1.175/managed-agents-docs/MA-tools-skills.md`).**
- `skills` on the agent is a **REFERENCE array (NOT inline content)**, **max 20 per agent**:
  ```
  skills: [
    { type: "anthropic", skill_id: "xlsx" },                          // pre-built document skills
    { type: "custom",    skill_id: "skill_abc123", version: "latest" } // your org's skills
  ]
  ```
  - **anthropic** — pre-built Anthropic document skills (`xlsx`/`docx`/`pptx`/`pdf`); `skill_id` is the **name**.
  - **custom** — `skill_id` from a **SEPARATE Skills API** (`skills-2025-10-02`, distinct from agent-create's `managed-agents-2026-04-01`) with full CRUD + versions at `/v1/skills`, `/v1/skills/{id}`, `/v1/skills/{id}/versions/{version}`, … + optional `version` (`"latest"` or a number).
  - Skills are **filesystem-based, load-on-demand**; the agent auto-uses them when relevant.
- **Scope-shaping implication (the plan must reckon with this):** because skills are REFERENCES, honoring them is NOT "materialize inline content". It splits:
  1. **anthropic skill refs** (`xlsx`/`docx`/`pptx`/`pdf`) → map to the locally-available Anthropic document skills. **Spike sub-question:** are these pre-built skills present for a LOCAL `claude` (bundled? a plugin? absent?)? If absent, the honest scope is "anthropic skill refs require the skill present in the worker's config/plugins" (document it, S3-style honest deferral), OR source them.
  2. **custom skill refs** → require ma-api to implement the **Skills API** (`/v1/skills` CRUD storing the skill DEFINITION — the `SKILL.md` + supporting files; the create-body shape isn't in the extracted doc — check the SDK `skills-2025-10-02` type or a fuller ref) + at spawn, materialize the referenced `skill_id@version`'s definition into the worker's `<CLAUDE_CONFIG_DIR>/skills/<name>/`. This is a **substantial new control-plane surface** — decide in the spec whether to (a) implement the full Skills API, (b) a minimal store-and-materialize, or (c) honestly defer custom skills and honor only anthropic refs first. Against-YAGNI: prefer the fuller path, but scope explicitly.

**Unknown #2 — how `claude` loads skills. PARTIALLY settled; one billed probe remains.**
- Claude Code loads skills from **`<CLAUDE_CONFIG_DIR>/skills/<name>/SKILL.md` directories** (confirmed: `~/.claude/skills/` holds `find-skills`, `learned`, `verifying-authoritative-claims`, … each a dir with a `SKILL.md`). Plugin skills + project `.claude/skills/` also exist.
- So the materialization TARGET is the worker's isolated `CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md`. **Still needs a billed probe:** does a headless `claude --print --output-format stream-json` worker with an **isolated** `CLAUDE_CONFIG_DIR` containing a materialized skill actually LOAD + honor it (invoke the skill on prompt)? Gate behind `CCM_LIVE` (billed, pre-approved).

## Seams (all `managed-agents-api/`)
- `core/types.ts:12,63` — `skills: unknown[]` on the agent + snapshot.
- `routes/server.ts:720` (agent create captures `skills`), `:833` (snapshot carries `found.skills`) — captured-but-ignored today.
- **S3 config-dir materialization:** `MA_WORKER_CONFIG_MODE` (`inherit`|`isolated`|`allowlist`); `resolveWorkerConfigDir` mints a persistent per-session `CLAUDE_CONFIG_DIR` (keyed by `claude_session_id` under the store dataDir) in isolated/allowlist mode; `cloud-driver/session.ts:137` threads `CLAUDE_CONFIG_DIR`. **Skills materialization must write into that dir** — and be reawaken-safe (S2 reuses the persistent dir; the skills must persist or be re-materialized on reawaken, like the `ma-peers` config in S5 P2). In **inherit** mode the worker already sees the operator's `~/.claude/skills` — decide whether agent-declared skills ADD to that or only apply in isolated (permissive default: inherit already gives operator skills; agent `skills` most naturally materialize in isolated/allowlist).
- ADR-036 (S3) is where the deferral is recorded (un-defer here); the sweep discipline (grep all surfaces) applies.

## Suggested shape (settle in the spec/plan after the spike)
- If `skills` carries inline content → materialize each as `<configDir>/skills/<name>/SKILL.md`; if it's references/`skill_id` → the honest behavior may be "the skill must pre-exist in the config dir / can't be materialized from a bare id" (document that, like S3's honest deferrals). The spike decides.
- Acceptance (mirror A7/A4h style): an agent created WITH a skill declared → its cloud worker can INVOKE that skill in a turn, verified LIVE (billed) from the turn's tool/skill-use events — the oracle is the skill actually firing, not ma-api's self-report.
- `$0` tier: assert the skill files are materialized into the (fake) worker's config dir with the right content/paths; reawaken re-materializes.

## Disciplines (non-negotiable — same as S1–S5)
- **spec→plan→exec with independent adversarial subagent review at EVERY boundary + two-sided closure**; `spec-plan-exec-workflow` skill; **the SPIKE first** (settle the wire before the spec claims anything).
- **Shared-worktree git: pathspec-only** (`git add -- <paths>`, `-m` before `--`), never `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit's staged set.
- **subagent-driven exec** (fresh implementer per task + task reviewer + final whole-branch review); guide with the axis (long-term-correctness, never-minimal, permissive-default, Role-4, honest-deferral-not-fake).
- **Billed probes pre-approved** (2026-07-08 user directive: all E2E using this project + real upstream model — run without asking; judicious).
- **Role-4:** never change `SessionStatus`; non-SDK data only in `metadata["ma:runtime"]`; skills materialization writes to the config-dir (files), not the SessionObj.
- **Output in Chinese; no hard-wrapping prose.** git-guard footgun: create docs with the Write tool.

## On completion
ADR-040 (skills materialization decision + the recovered `skills` wire shape + the config-dir contract + honest scope if references-only); flip the (to-be-written) A-skills spec to Accepted; update `managed-agents-api/README.md` (S3 "skills remain deferred" → honored) + un-annotate ADR-036's "skills DEFERRED". Living-doc: [`docs/plans/2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) "Post-S5 roadmap" section tracks this.
