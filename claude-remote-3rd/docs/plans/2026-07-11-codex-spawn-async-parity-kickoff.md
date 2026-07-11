# Kickoff — codex_spawn Async Parity

Copy-paste this into a fresh Claude Code session (in `/home/xp/src/neighbors`) to execute the plan.

---

You are implementing the **codex_spawn async parity** feature for the `codex-subagent` plugin (source of truth: `claude-remote-3rd/codex-broker`).

**Execution method:** Use the `superpowers:subagent-driven-development` skill — dispatch a fresh implementer subagent per task, a task review (spec + quality) after each, and a broad whole-branch review at the end.

**Branch strategy (large change: 10 drift-guarded files + many scenario tests; the main worktree is shared with active peers):** create an isolated **git worktree** via `superpowers:using-git-worktrees` and implement there, merging back to `main` when green. (If you deliberately stay on shared `main` instead, use strict pathspec staging, a **feature-namespaced ledger** `.superpowers/sdd/progress-codex-spawn.md` — do NOT touch the existing `progress.md` which belongs to another feature — and scope each review package to `my-commit-parent..my-commit`.)

**Ledger:** seed `.superpowers/sdd/progress-codex-spawn.md` with `BASE: <HEAD-at-start>` + a pointer to the plan + the 8-task list; append one line per task as its review comes back clean (survives compaction).

**Read first, in order:**
1. Plan: `claude-remote-3rd/docs/plans/2026-07-11-codex-spawn-async-parity-plan.md` (task-by-task, TDD, has Global Constraints — obey them; use `scripts/task-brief` to hand each implementer only its task).
2. Spec (requirements source of truth): `claude-remote-3rd/docs/spec/2026-07-11-codex-delegate-async-parity.md` (v5) — read §2 (mechanisms) + §4 (decomposition) + §5 (all ACs) before touching code.
3. Current architecture: `plugins/codex-subagent/docs/ARCHITECTURE.md`.

**Non-negotiable constraints (from the plan's Global Constraints):**
- Edit ONLY `claude-remote-3rd/codex-broker/src/…`. NEVER hand-edit `plugins/codex-subagent/mcp|codex/…` — after each source change run `bun plugins/codex-subagent/scripts/sync-core.mjs` then `bun plugins/codex-subagent/test-selfcheck.mjs` + `bun codex-broker/test-selfcheck.mjs` (drift-guard + tiers must stay green).
- TDD: failing test first, watch it fail, minimal impl, watch it pass, commit. Tests are `$0` contracts in `codex-broker/scenarios/` (fake connector, no real app-server); use injectable clock / short real timeouts, never long wall-clock sleep.
- **NO plugin-layer gate auto-decline** anywhere — gates are pinned + surfaced to Claude (spec §2.4). Task 4 includes a regression assertion that no automatic `rejectOpenGates` path exists.
- Shared git worktree (if not using an isolated one): stage only exact paths (`git add -- <paths>`), never `git add -A`; commit per green task.
- `MAX_HANDLES=1024` must land in BOTH the code constant AND `plugin.json.userConfig.MAX_HANDLES.default` (the production source via `.mcp.json`).
- **Rename surface is 4 assertion sites (incl. `mcp-server-smoke.mjs:24`) + `mgr.delegate(` call sites + `codex-driver.md:43` allowed-tools whitelist** — Task 1 does the code/whitelist surfaces, Task 8 sweeps docs/comments; re-grep `codex_delegate` after Task 8 → zero except historical.

**Execute tasks 1→8 in order.** Task 1 = rename codex_delegate→codex_spawn + codex_await skeleton + all 4 tool-name-set assertion sites (sorted string `codex_answer,codex_await,codex_interrupt,codex_list,codex_poll,codex_resume,codex_send,codex_spawn,codex_start,codex_stop`). Task 2 = the enabling accumulator refactor (everything reads it). Tasks 3–7 layer on it; Task 8 syncs docs. Each task lists exact Files, Interfaces, test code, and commands.

**After each task:** re-vendor + run both selfchecks green, then request review (two-stage per subagent-driven-development) before the next task. Keep the plan's checkboxes + the namespaced ledger updated as you go.

**Real-backend billed E2E is pre-authorized** for this repo — but this plan is entirely `$0` fake-connector contracts; the 3 billed follow-ups (spec §5 / plan "Standing follow-ups") are tracked in BACKLOG, NOT part of this plan.

Start by creating the worktree + seeding the ledger, then Task 1.

