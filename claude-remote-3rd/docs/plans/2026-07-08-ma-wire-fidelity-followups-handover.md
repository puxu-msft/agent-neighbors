# Handover — plan W wire-fidelity follow-ups (W2 + W3 + closeout remain)
# 交接 —— 计划 W wire 保真度补全(W2 + W3 + 收尾未完)

**Date:** 2026-07-08 · **For:** a fresh session finishing plan W · **Why handover:** the driving session's context filled after module A (skills) + plan W's W1; W2/W3/closeout are well-specified in the reviewed plan and clean to pick up.

## Status
- **Plan W** (reviewed, closure-reached): [`2026-07-08-ma-wire-fidelity-followups-plan.md`](2026-07-08-ma-wire-fidelity-followups-plan.md) — commit `cb24fc2`. Read it FULLY; it has the settled SDK facts + per-item impl + tests + guardrails.
- **W1 DONE** (`ac8e6d9` + `db977ef`): `session.error` → SDK `error:{unknown_error,message,retry_status}` for the genuine terminal sites (cloud result-error, worker fail); the codex `EVENT.ERROR` → `retry_status` keyed on codex's `willRetry` (retrying/exhausted, never a false terminal — it doesn't tear down); informational notes (skills + codex gate-expired) → the ma-specific **`session.notice`** event. Helpers `sessionError`/`sessionNotice` in `core/events.ts`. SDK-client event oracle + notice-tolerance oracle in `test/sdk.e2e.test.ts`. ADR-040 §deviations #1 marked RESOLVED. Suite: **420 tests, 0 fail** (22 skip billed).
- **REMAINING: W2, W3, closeout.**

## W2 — 5 GET list routes → SDK `PageCursor {data, next_page}` (plan §W2)
Convert EXACTLY these 5 GET routes to `{data, next_page:string|null}` (NOT a `{data}`-grep — that would wrongly hit the POST-events turn echo at `routes/server.ts:1387`): `GET /v1/agents` (`:1246`), `GET /v1/sessions` (`:1275`), `GET /v1/sessions/{id}/events` (`:1392`), `GET /v1/skills` (`:1418`), `GET /v1/skills/{id}/versions` (`:1460` — NOT paged today, ADD `paging()`). `next_page = String(page+1)` when slice.length===limit else null (a shared `listEnvelope` helper). `/v1/agents` is ma-only (no SDK list → internal-consistency only). Oracle: real `@anthropic-ai/sdk` `for await … .list({limit:2})` over >limit skills+sessions items yields ALL across pages.

## W3 — operator-supplied `cfg.config_dir` skills materialization, leak-free (plan §W3)
Un-gate materialization from `isMaDerived`-only → materialize into ANY dedicated config dir (isolated/allowlist, `configDir!=null`); only `inherit` stays no-materialize. Leak prevention: an ma-managed manifest `<configDir>/skills/.ma-managed.json` — before materializing, rm manifest-listed dirs NOT in the current set (each `sanitizeSkillDir`-checked; operator's own non-manifest dirs untouched), materialize, rewrite manifest. **Never-throw EVERY manifest fs op** (read+stale-rm+write) + atomic write (tmp+renameSync) — `materializeSkills` is in the pre-await double-spawn-guard region. Emit `session.notice` (from W1) on manifest failures. Document the concurrent-different-agent-same-dir race as residual (ADR-040). SK5's operator-dir arm flips "not written" → "written"; add the leak-free-sequential-reuse test.

## Closeout
1. Whole-branch adversarial review of merged W1+W2+W3 (fresh reviewer): no session.error consumer reads `.message`; 5 list routes consistent + turn-echo untouched; manifest can't rm outside `<dir>/skills/`; SK1–SK8 + oracles green.
2. Update **ADR-040 §deviations**: #2 (page-cursor) RESOLVED-by-W2; #3/spec §8.a (operator-dir) un-deferred by W3 + document the concurrent-share residual. Update spec A §8.a. Note W in the S0 index + handover roadmap.
3. `bun test` green; the billed SK1 arms + W1's sdk.e2e are unaffected by W2/W3 (verify parse).

## Disciplines (unchanged from module A / plan W)
subagent-driven (fresh implementer per item + independent adversarial review + two-sided closure); **pathspec-only** git (`git add -- <paths>`, `-m` before `--`, verify `--cached --name-status`; a peer is concurrently active on "plan B" — leave their files alone); honest-over-uniform; Role-4; never-throw + path-safety preserved. Reviewer agents from this session (resume via SendMessage for continuity if still warm): plan reviewer `a76968a43e7c54ead`, code reviewer `a5c15d270f3b34163`.
