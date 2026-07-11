# Kickoff — codex_spawn Async Parity

Copy-paste this into a fresh Claude Code session (in `/home/xp/src/neighbors`) to execute the plan.

---

You are implementing the **codex_spawn async parity** feature for the `codex-subagent` plugin (source of truth: `claude-remote-3rd/codex-broker`).

**Read first, in order:**
1. Plan: `claude-remote-3rd/docs/plans/2026-07-11-codex-spawn-async-parity-plan.md` (task-by-task, TDD, has Global Constraints — obey them).
2. Spec (requirements source of truth): `claude-remote-3rd/docs/spec/2026-07-11-codex-delegate-async-parity.md` (v5) — read §2 (mechanisms) + §4 (decomposition) + §5 (all ACs) before touching code.
3. Current architecture: `plugins/codex-subagent/docs/ARCHITECTURE.md`.

**Non-negotiable constraints (from the plan's Global Constraints):**
- Edit ONLY `claude-remote-3rd/codex-broker/src/…`. NEVER hand-edit `plugins/codex-subagent/mcp|codex/…` — after each source change run `bun plugins/codex-subagent/scripts/sync-core.mjs` then `bun plugins/codex-subagent/test-selfcheck.mjs` + `bun codex-broker/test-selfcheck.mjs` (drift-guard + tiers must stay green).
- TDD: failing test first, watch it fail, minimal impl, watch it pass, commit. Tests are `$0` contracts in `codex-broker/scenarios/` (fake connector, no real app-server); use injectable clock / manual timer firing, never wall-clock sleep.
- **NO plugin-layer gate auto-decline** anywhere — gates are pinned + surfaced to Claude (spec §2.4). Task 4 includes a regression assertion that no automatic `rejectOpenGates` path exists.
- Shared git worktree: stage only exact paths (`git add -- <paths>`), never `git add -A`; commit per green task.
- `MAX_HANDLES=1024` must land in BOTH the code constant AND `plugin.json.default` (the production source via `.mcp.json`).

**Execute tasks 1→8 in order.** Task 1 = rename codex_delegate→codex_spawn + codex_await skeleton + the 3 tool-name-set assertion sites (sorted string `codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop`). Task 2 = the enabling accumulator refactor (everything reads it). Tasks 3–7 layer on it; Task 8 syncs docs. Each task lists exact Files, Interfaces (names/types neighboring tasks rely on), test code, and commands.

**After each task:** re-vendor + run both selfchecks green, then request review (two-stage per subagent-driven-development) before the next task. Keep the plan's checkboxes updated as you go.

**Real-backend billed E2E is pre-authorized** for this repo — but this plan is entirely `$0` fake-connector contracts; the 3 billed follow-ups (spec §5 / plan "Standing follow-ups") are tracked in BACKLOG, NOT part of this plan.

Start with Task 1.
