# SPIKE findings — honor agent `skills` (materialize into the worker config-dir)
# 概念验证结论 —— 兑现 agent `skills`(物化进 worker config-dir)

**Date:** 2026-07-08 · **For:** the ADR-040 + A-skills spec that follows · **Claude probed:** 2.1.202 · **Status:** SPIKE COMPLETE — all load-bearing unknowns settled (wire + billed).

This is the PoC conclusion doc for the "A — honor agent `skills`" module (kickoff: [`../../docs/plans/2026-07-08-ma-native-a-skills-kickoff.md`](../../docs/plans/2026-07-08-ma-native-a-skills-kickoff.md)). Probe code: [`probe.sh`](probe.sh); captured turn: [`probe-turn.jsonl`](probe-turn.jsonl).

---

## What the `skills` field carries (authoritative — MA-tools-skills.md)

`skills` on the Managed Agents agent object is a **REFERENCE array (NOT inline content)**, **max 20 per agent**:

```
skills: [
  { type: "anthropic", skill_id: "xlsx" },                          // pre-built doc skills (xlsx/docx/pptx/pdf); skill_id = the NAME
  { type: "custom",    skill_id: "skill_abc123", version: "latest" } // your org's skills, from a SEPARATE Skills API
]
```

- **anthropic** — pre-built Anthropic document skills; `skill_id` is the **name** (`xlsx`/`docx`/`pptx`/`pdf`).
- **custom** — `skill_id` from a **separate Skills API** (`skills-2025-10-02`, distinct from agent-create's `managed-agents-2026-04-01`) with full CRUD + versions at `/v1/skills`, `/v1/skills/{id}`, `/v1/skills/{id}/versions/{version}` + optional `version` (`"latest"` or a number).
- Skills are **filesystem-based, load-on-demand**; the agent auto-invokes them when relevant.

Because skills are REFERENCES, honoring them is NOT "materialize inline content" — it splits into an **anthropic-source** problem and a **custom-store-and-materialize** problem (see Scope below).

---

## How `claude` 2.1.202 loads skills — settled by binary RE + a billed probe

### 1. User-scope skill dir = `$CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md` (the materialization target)

Binary RE (`/home/xp/.local/share/claude/versions/2.1.202`, minified but not stripped):

- The config root getter: `Zr = () => (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")).normalize("NFC")`.
- The skill loader (`CVe`) logs its roots: `Loading skills from: managed=${join(XI(),".claude","skills")}, user=${join(Zr(),"skills")}, project=[<cwd>/.claude/skills, …]`.

So the **"user" skill scope = `join(CLAUDE_CONFIG_DIR, "skills")`**. Materializing into `<configDir>/skills/<name>/SKILL.md` lands exactly in the user scope the loader scans — and since S3's isolated/allowlist mode already mints a persistent per-session `CLAUDE_CONFIG_DIR`, that dir is precisely where skills must be written. The kickoff assumption holds **exactly**.

### 2. Five skill sources (loader log + init event)

| Source | Root | Config-dir-dependent? |
|---|---|---|
| managed (enterprise) | `join(XI(),".claude","skills")` | no (managed settings) |
| **user** ← our target | `join($CLAUDE_CONFIG_DIR,"skills")` | **YES** |
| project | `<cwd>/.claude/skills` | no (cwd) |
| bundled | `join(claudeTempDir(),"bundled-skills",<version>)` — extracted from the binary | no (ships in binary) |
| plugins | `~/.claude/plugins/.../skills` (marketplace/plugin) | operator config |

### 3. Billed probe — a materialized custom skill is LOADED + INVOKED in an isolated config dir ✅

`CCM_LIVE=1 bash probe.sh` (real claude 2.1.202, env-auth, empty isolated `CLAUDE_CONFIG_DIR`, clean empty cwd). A custom skill `spike-codeword` was materialized at `$CFG/skills/spike-codeword/SKILL.md` carrying a **per-run nonce** (`ZEBRA-QUARTZ-3932`) that appears in NO prompt. Result:

- `system/init` event listed `"skills":["spike-codeword", …]` — **the materialized skill was discovered at startup** from the isolated config dir.
- A `Skill` tool-use fired: `{"input":{"skill":"spike-codeword"},"name":"Skill"}`.
- The injected skill body echoed its base dir: `Base directory for this skill: $CFG/skills/spike-codeword`.
- The **nonce surfaced** in the turn → un-fakeable proof the file was loaded + read.

Oracle = the skill actually firing + a file-only nonce appearing, NOT ma-api's self-report. This is the kickoff's remaining billed gate — PASSED.

### 4. Anthropic doc skills (xlsx/docx/pptx/pdf) are NOT bundled — they need materialization (or the plugin present)

The probe's isolated-config-dir `init` skills list contained the **bundled** skills that ship in the 2.1.202 binary (`deep-research`, `dataviz`, `verify`, `code-review`, `simplify`, `run`, `claude-api`, `update-config`, `fewer-permission-prompts`, `loop`, `batch`, `run-skill-generator`) — proving bundled skills load config-dir-independently — but it did **NOT** contain `xlsx`/`docx`/`pptx`/`pdf`. Those are distributed as the **`anthropic-agent-skills` marketplace plugin** (present locally at `~/.claude/plugins/marketplaces/anthropic-agent-skills/skills/{xlsx,pdf,pptx,docx,…}`; upstream mirror at `~/refs/claude-skills/skills/`). In an **isolated** config dir they are absent unless materialized.

**Consequence for the spec:** an `{type:"anthropic",skill_id:"xlsx"}` ref, in isolated/allowlist mode, must be materialized into `<configDir>/skills/xlsx/` by COPYING from a local anthropic-skills source (a resolvable library dir), else honestly deferred (S3-style) with a surfaced reason. In `inherit` mode the worker already sees the operator's `~/.claude` plugins, so if the operator has the anthropic-agent-skills plugin installed the ref is already satisfiable there — the agent-declared skills most naturally materialize in isolated/allowlist.

---

## Scope the spec must reckon with (against-YAGNI: prefer the fuller path, scope explicitly)

1. **Materialization mechanism (shared):** in isolated/allowlist mode, for each declared skill ref, write/copy a skill dir into `<configDir>/skills/<name>/`. Must be **reawaken-safe** (S2 reuses the persistent dir; re-materialize on reawaken like S5 P2 re-writes the `ma-peers` config, OR persist so it survives). The S2 TTL sweep already rms only the ma-derived `<dataDir>/worker-config/<claude_session_id>` dir, so materialized skills under it are swept with the transcript.
2. **anthropic refs** → resolve `skill_id` (xlsx/docx/pptx/pdf) against a **configured local anthropic-skills library** (env-pointed; default to the anthropic-agent-skills marketplace path if present) and copy the dir. Absent source → honest-defer (surface a `session.error`-style note, don't fake).
3. **custom refs** → require the **Skills API** (`/v1/skills` CRUD storing the skill DEFINITION = `SKILL.md` + supporting files, with versions) + spawn-time materialization of the referenced `skill_id@version`. This is a **substantial new control-plane surface**. Spec must decide: (a) full Skills API, (b) minimal store-and-materialize, or (c) honestly defer custom, honor anthropic first. The against-YAGNI axis leans toward the fuller path, scoped in phases.
4. **`inherit` vs `isolated`:** inherit already gives the worker the operator's skills; agent `skills` most naturally materialize in isolated/allowlist (permissive default = inherit, so this is opt-in-consistent with S3).

---

## Seams (all `managed-agents-api/`)

- `core/types.ts:12,63` — `skills: unknown[]` on `AgentObj` + `SessionAgentSnapshot` (carried, ignored today).
- `routes/server.ts:720` (create captures `b?.skills`), `:833` (snapshot carries `found.skills`), `:824-836` snapshot build.
- `routes/server.ts:512-517` `resolveWorkerConfigDir` (mints the persistent `<dataDir>/worker-config/<claude_session_id>` dir in isolated/allowlist); `:519-601` `spawnCloudWorker` (the create+reawaken shared spawn — materialization must run here or just before, for BOTH paths); `:638-698` `reawaken` (re-materialize point); `:790-800` create resolves mode+configDir; `:403-432` `sweepHibernated` (rms the ma-derived dir).
- `cloud-driver/session.ts:135-137` threads `CLAUDE_CONFIG_DIR`.
- ADR-036 (S3) records the deferral: *"skills are DEFERRED (they need config-dir materialization; carried on the snapshot, un-defer as a follow-up)"* — un-defer here.

## Reproduce

```
cd managed-agents-api/exp/2026-07-08-ma-skills-materialization   # (or the exp/ path)
CCM_LIVE=1 bash probe.sh    # billed; prints init skills list, Skill tool-use, PASS/FAIL on the nonce
```

---

## §8.c micro-probe — the built-in `Skill` tool survives a narrow `--allowedTools` (billed, 2026-07-08)

[`probe-allowlist.sh`](probe-allowlist.sh) ran the materialized skill under `--permission-mode default` with two allowlists: **A** = `Read Write` (Skill NOT granted), **B** = `Read Write Skill`. **In BOTH runs the `Skill` tool FIRED and the file-only nonce surfaced.** So a materialized skill is INVOCABLE in a narrow-allowlist worker **even when `Skill` is omitted from `--allowedTools`** — unlike S3's A4c finding that MCP custom tools (`mcp__acp-custom__*`) get stripped by a narrow allowlist and need explicit re-granting. The asymmetry is real: `Skill` is a core built-in, not an MCP tool.

**Consequence for the plan (§8.c ANSWERED):** skill *invocation* does NOT require appending `Skill` to the allowlist grant. The plan MAY still append `Skill` defensively (cheap insurance against version drift) but it is not load-bearing. **Separate, still-real caveat:** a doc skill's `scripts/` (e.g. `xlsx`'s python) need their supporting tools — notably **`bash`** — enabled to EXECUTE; a narrow allowlist that omits `bash` loads the skill but blocks its scripts. ma documents this (the operator's allowlist choice), it does NOT auto-grant `bash` (that would over-reach the tools axis).
