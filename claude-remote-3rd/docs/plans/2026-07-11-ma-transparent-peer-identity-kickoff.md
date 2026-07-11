# Kickoff — Transparent Peer Identity implementation

Copy-paste this to start a fresh session (or dispatch as a subagent chain) to implement the plan.

---

You are implementing **transparent peer identity** for ma-api: replacing the `/mcp` secret-face worker-token registry with the worker's own real ma session id. This is a cross-repo refactor (`managed-agents-api/`, `rc-bridge/`, `ccr-ingress/`) in a **shared git worktree** used by parallel peers.

**Read first, in order:**
1. Spec: `claude-remote-3rd/docs/specs/2026-07-11-ma-transparent-peer-identity.md` — the WHAT/WHY, the honest give-up posture (§3.3), and the two user rulings (B1 depth-bypass accepted → quota is the fork bound; m4 loopback-exempt gate).
2. Plan: `claude-remote-3rd/docs/plans/2026-07-11-ma-transparent-peer-identity-plan.md` — the phased, TDD, bite-sized tasks (A→G).

**Method:** Use `superpowers:subagent-driven-development` — one fresh subagent per task, two-stage review between tasks. Follow each task's TDD steps (write failing test → verify red → implement → verify green → commit) exactly.

**Hard rules (repo CLAUDE.md + spec Global Constraints):**
- **Shared worktree:** stage with precise pathspec ONLY (`git add -- <paths>` / `git commit -- <paths>`). NEVER `git add -A`/`-am`/`.`. Verify `git diff --cached --name-status` before every commit. Before touching a shared file, `list` peers + coordinate (intercom); if a peer holds a region, don't clobber.
- **Non-vacuous tests:** every regression/fix test must be shown to fail without the fix (revert-red / restore-green). Wire/format correctness judged by an INDEPENDENT oracle (an explicit hard-coded expected value), never a self-consistent encode↔decode. See skill `intercom-test-discipline`.
- **No secret reintroduction:** do not bring back any registry, `randomBytes`, mint/revoke lifecycle, or secret-hygiene rule. The §3.6 authz seam stays a strict no-op (or a pure doc reservation) — if a thin seam looks like dead weight, surface to the user, don't silently add dead code.
- **Sweep discipline** (skill `intercom-sweep`): before claiming "done", grep the full tree for `MA_MCP_WORKER_TOKEN` / `workerToken` / `worker-tokens` / `.mint(` / `.revoke(` across all three repos + docs + tests + fixtures, and triage every hit.

**Ordering:** Phase A (ma-api cloud identity) → B (gate exemption) → C (bridge cross-repo) → D (delete secret face, ONLY after A/B/C migrate every consumer) → E (posture tests) → F (docs/ADR) → G (billed live E2E, isolated `CLAUDE_CONFIG_DIR` + test intercom namespace; pre-authorized per repo CLAUDE.md, run judiciously).

**Billed live E2E is pre-authorized** for Phase G — run it against real claude to prove the transparent-id callback + custom-header `${MA_MCP_SESSION}` interpolation; don't downgrade to "should I run it?".

**On completion:** update the spec status (Draft → Accepted ✓ implemented), sync the README + ADR annotations (Phase F), and run a merged-state review (doc↔code reconciliation, integration seams) via an adversarial subagent before declaring done.
