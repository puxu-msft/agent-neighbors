# Form-B Shim — Kickoff Prompt

Paste this into a fresh session to implement Form-B (v2 Stage 6). It runs against a logged-in `claude`
and the built repo.

---

You are implementing **Form-B**, the `CLAUDE_CODE_EXECUTABLE` stream-json shim for the enhanced ACP
adapter, in `/home/xp/src/neighbors/claude-remote-3rd/acp-adapter`.

**Read first (in order):**
1. `docs/form-b-shim/design.md` — the spec/design of record (v0.2; both adversarial reviews closed).
   Internalize the Global Constraints and the security invariants §9.1–§9.8.
2. `docs/form-b-shim/plan.md` — the phased TDD plan you will execute (Phases 0, 1, 2, **3.0**, 3, 4, 5,
   Closeout). Read the "Plan review record" — two adversarial reviews shaped it; the fixes there are
   load-bearing, not optional.
3. Skim `src/pipeline/record.ts` (the content-free `TurnRecord` pattern your `ShimFrameRecord` mirrors
   but is deliberately separate from), `src/driver/local-sdk.ts` (the one `sdk.query` site you wire),
   `src/version.ts` (build extraction), and `exp/cc-internals/tools/proto-sniff.mjs` (the lineage —
   but do NOT port its positional-arg sniff or its `preview(textOf(...))` content-bearing trace).

**Workflow (this repo shares one git worktree with peer sessions):**
- Invoke the `spec-plan-exec-workflow` skill and follow it. TDD each task: failing test → `bun test
  test/shim-<m>.test.ts` (see it fail) → minimal impl → green → commit.
- **Start with Phase 0** — the `spawnClaudeCodeProcess` probe (kept under `exp/form-b-probe/` + a
  `FINDINGS.md`, committed with the recorded stream-json fixture). Do NOT build `spawn-hook.ts` until you
  have proven on real `claude` that a `PassThrough`-wrapped `SpawnedProcess` flows frames AND stdin `.end()`
  triggers the CLI's graceful shutdown (child exits fast, not after the ~2 s hard-kill).
- **Phase 3.0 before Phases 3/4:** build and unit-test `test/support/fake-claude.mjs` FIRST — its two
  mutually-exclusive markers (stdin-EOF→`graceful`, kill→`killed`) are what make every teardown/orphan oracle
  real. A double that writes `graceful` from a generic exit handler makes those tests lie.
- **Two load-bearing gotchas the plan pins (do not regress):** (1) hybrid `wire.ts` must NOT rewrite
  `options.env` — `params.env` carries shipped per-session isolation (`CLAUDE_CONFIG_DIR/<sid>` + intercom
  namespace); only set `spawnClaudeCodeProcess` + the operator-lock strip. (2) `tap.ts` EOF propagation is
  **src-EOF → `dst.end()`** (input EOF forwarded to the child) — the graceful-teardown linchpin.
- **Commit discipline:** pathspec only — `git add -- <paths>`, never `git add -A`/`-am`. Verify
  `git diff --cached --name-status` shows only your files before each commit. Commit every green phase.
- **Security is load-bearing here, not optional:** content capture is default-OFF; the operator-lock
  strip (§9.2/N1) must reject client `spawnClaudeCodeProcess`/`pathToClaudeCodeExecutable`/`stderr` and
  the `CLAUDE_ACP_SHIM*`/`CLAUDE_CODE_EXECUTABLE` env keys; JSONL files are `0600`; child-env is sanitized;
  diagnostics never log `raw`. Each has a test in the plan — do not skip them.
- **Testing discipline** (`intercom-test-discipline` skill): byte-exact passthrough uses an independent
  buffer-compare oracle (not the writer's own state); the graceful-teardown check is an independent
  oracle (fake-claude writes a `graceful` marker), not a self-consistent assertion. Test behavior, never
  byte-pin template text.
- Before reporting "done": run the full `bun test` suite green + the gated `scenarios/shim-e2e.mjs` with a
  logged-in claude; then run the Closeout — an adversarial code-review subagent (correctness + security),
  close the loop to consensus, a final merged-state sweep, and write back the living docs (plan.md Stage 6
  SHIPPED + SHAs, README Form-B section + config table, CHANGELOG).

**Definition of done:** both wirings live (standalone bin byte-exact passthrough + secure JSONL; hybrid
`CLAUDE_ACP_SHIM=on` in-process below-SDK frames with graceful teardown and no client tap-bypass);
`CLAUDE_ACP_SHIM=off` is byte-identical to today; all plan tests + the real-claude gate green; docs回写 done.
