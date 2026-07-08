# Kickoff — EXECUTE plan A: honor agent `skills` (config-dir materialization)
# 开工(执行)—— 计划 A:兑现 agent `skills`(config-dir 物化)

Copy into a fresh session to EXECUTE the (already spec+plan reviewed, closure-reached) skills-materialization module subagent-driven. The spike + spec + plan are DONE and on `main`; this is pure execution.

## Read first
- **Plan (the how):** [`2026-07-08-ma-native-a-skills-plan.md`](2026-07-08-ma-native-a-skills-plan.md) — 2 phases, 8 tasks, each with a TDD test + a pathspec commit. Follow it task-by-task.
- **Spec (the what/why):** [`../specs/2026-07-08-ma-native-a-honor-skills.md`](../specs/2026-07-08-ma-native-a-honor-skills.md) (SK1–SK8 acceptance).
- **Spike (settled facts, don't re-derive):** [`../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md`](../../exp/2026-07-08-ma-skills-materialization/FINDINGS.md) — the billed proof + §8.c allowlist result.

## Load-bearing facts (from the reviewed plan — do NOT re-litigate)
- Materialize into `<configDir>/skills/<directory>/` (whole tree), **synchronously** (`mkdirSync`/`cpSync`), at the TOP of `spawnCloudWorker` — covers create + both reawaken paths.
- Materialize ONLY when `configDir === maDerivedConfigDir(claudeSessionId)` (already buildServer-scope, just call it); inherit/operator-`config_dir` → skip + emit a bare `{type:"session.error", message}` note.
- Skills API wire = SDK `skills-2025-10-02` (multipart `files[]`, content-free skill, content on versions, `version` string, ZIP download via `fflate`).
- Max-20 validation goes in `mintAgent` (covers /v1 AND MCP create paths).
- Honest-defer event = the bare `session.error` shape (matches the 4 existing emitters); ADR-040 records the shared SDK-deviation as a fix-together follow-up.

## Disciplines (non-negotiable — same as S1–S5)
- **subagent-driven:** fresh implementer per task (TDD: failing test first) + a task reviewer (spec-compliance + code quality) per task + a final whole-branch adversarial review at closeout. Guide subagents with the axis: long-term-correctness over ROI, never-minimal, permissive-default, honest-deferral-not-fake, Role-4 (skills are FILES, never SessionObj fields; `SessionStatus` unchanged), independent oracles (never self-consistent encode↔decode).
- **Shared-worktree git: pathspec-only** (`git add -- <paths>`, `-m` before `--`), never `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit's staged set (`git diff --cached --name-status`). Commit each task when its `bun test` (in `managed-agents-api/`) is green.
- **Billed probes pre-approved** (2026-07-08 user directive) for SK1 (`CCM_LIVE`); reuse the isolated-clean-config-dir + env-auth harness from `test/mcp-face.live.test.ts`.
- **Two-sided closure:** return to the SAME reviewer to confirm AGREED-RESOLVED; never self-certify.
- **Output in Chinese; no hard-wrapping prose. git-guard footgun: create docs with the Write tool.**

## On completion
Whole-branch review → **ADR-040** (`docs/decisions/2026-07-08-ma-native-a-skills-materialization.md`) → flip the spec to Accepted → update `managed-agents-api/README.md` (skills honored in isolated/allowlist) → un-annotate ADR-036's "skills DEFERRED" → update the S0 index + the handover roadmap ([`2026-07-07-ma-native-handover.md`](2026-07-07-ma-native-handover.md) §8 "A" row → done).
