# Kick-off — implement the governance pipeline + telemetry plan (P1→P4)

> **Purpose:** paste the fenced block below into a FRESH Claude Code session to EXECUTE the phased TDD plan at [`2026-07-07-governance-pipeline-telemetry.md`](2026-07-07-governance-pipeline-telemetry.md). The design + plan are DONE + reviewed; this session implements, phase by phase, TDD, per-phase adversarial review → pathspec commit.

---

```text
You are IMPLEMENTING the v2 governance pipeline + telemetry feature in the `claude-acp`
subproject at /home/xp/src/neighbors/claude-remote-3rd/acp-adapter — a SHARED,
multi-session, Bun-native git worktree (other Claude sessions edit here concurrently).

CWD: run all bun/git/tsc from claude-remote-3rd/acp-adapter/.

READ FIRST, IN ORDER:
  1. docs/plan/2026-07-07-governance-pipeline-telemetry.md — THE PLAN. Execute it
     phase by phase (P1→P4), task by task, step by step. It is bite-sized TDD with
     real code, exact paths, exact commands.
  2. docs/governance-pipeline-telemetry-design.md — the design-of-record (the WHY;
     §-refs in the plan point here). Round-2 subtleties are called out in both docs.

EXECUTION RULES:
  - Use superpowers:subagent-driven-development (fresh subagent per task + review
    between) OR executing-plans (inline with checkpoints). Prefer subagent-driven.
  - TDD: write the failing test, watch it fail, implement minimally, watch it pass.
  - PER-PHASE: bun test + bun run typecheck + bun run lint green + >=80% per-file
    coverage, THEN an INDEPENDENT adversarial subagent review to consensus (correctness
    + the round-2 subtleties + non-vacuous tests via mutation probes), THEN the pathspec
    commit(s). Double-sided closure before moving to the next phase.
  - If a review surfaces a DESIGN problem (not a bug): PAUSE, update the design-of-record,
    discuss with the user. Don't push through.

HARD RULES (SHARED WORKTREE + design invariants):
  - ⚠️ PRE-FLIGHT: src/consumer.ts + src/session.ts are (or were) DIRTY from a peer's
    Phase E steering work — they overlap P1.3 (consumer settle sites) + P2.4 (session
    Seam B). BEFORE editing either: check `git status`, coordinate with the peer
    (intercom send the exact files/regions; confirm zero-overlap or serialize), or use
    the git-preference:avoiding-shared-worktree-conflicts filtered-patch recipe to
    commit only your own hunks. Re-verify `git diff --cached --name-status` before EVERY
    commit — your acp-adapter/ paths only.
  - Stage ONLY your own paths with an explicit pathspec: git add -- <paths>. NEVER
    git add -A / . / -am. Conventional commits via git commit -F <file>.
  - reduce.ts FRAME OUTPUT is verbatim — golden/neutral-compat/gap-8 stay green
    byte-for-byte. Only the settle struct + SdkResultMessage type grow.
  - The settle-test blast radius is SIX strict toEqual assertions (5 in reducer.test.ts
    + 1 in turn.test.ts:68), NOT five. Update all six in P1.2.
  - Pipeline injection is optional/default-absent → prove ZERO behaviour change when
    telemetry is off (existing suites untouched + a dedicated assertion).
  - battle-tested-over-hand-rolled: use the OTEL SDK exporters (pinned in the plan);
    don't hand-roll the OTLP wire.
  - Content-free is STRUCTURAL: closed TurnRecord + a NEGATIVE test + a key-whitelist
    serializer at the sink boundary.

EXIT CRITERIA (from the plan's P4 gate): telemetry records reach a fake OTEL/HTTP
collector for every turn (normal/cancelled/error, no content ever); fail-open (dead
collector never blocks a turn); flush-on-shutdown; operator-locked + fail-closed config;
the stdio agent + all existing suites unchanged when telemetry is off; living docs
(plan's File-by-file as-built, README/spec status, design §-as-built) updated at close.

START: read the two docs, then begin P1 Task 1.1. Don't stop between clear steps;
stop to ask only on a conflict / hard fork / destructive op / design problem.
```
