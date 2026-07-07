# Kickoff — implement S5 (worker identity & peer comms)
# 开工提示词 —— 实施 S5(worker 身份与 peer 通信)

Copy into a fresh session to execute the S5 plan. Two adversarial review rounds are closed (all findings AGREED-RESOLVED); this is implementation, not re-litigation.

将本提示词复制进新会话以执行 S5 计划。两轮对抗复审已闭环(全条 AGREED-RESOLVED);这是实施,不是重议。

---

You are implementing **S5 — worker identity & peer communication** (`managed-agents-api/`), the top-of-stack native-fidelity module. S1-S4 are Accepted & on `main`; S5's prerequisites are all satisfied. S5 makes a spawned worker a **first-class peer**: token-derived identity, `/mcp` callback to drive its **tree** + spawn depth-bounded sub-peers, and intercom mesh membership.

**Read first (in order):**
1. Plan: [`docs/plans/2026-07-07-ma-native-s5-plan.md`](./2026-07-07-ma-native-s5-plan.md) (rev 2.1, reviewed & sound). **Authoritative.** Note the round-2-closure block at the top — those precision items are binding.
2. Review report: [`docs/plans/2026-07-07-ma-native-s5-plan-review-2026-07-07-1.md`](./2026-07-07-ma-native-s5-plan-review-2026-07-07-1.md) — every finding + disposition.
3. Spec: [`docs/specs/2026-07-05-ma-native-worker-identity-peer-comms.md`](../specs/2026-07-05-ma-native-worker-identity-peer-comms.md) — acceptance A7/A7p/A7m/A7h.
4. S4 ADR-038 (the `/mcp` face S5 extends): [`docs/decisions/2026-07-07-ma-native-s4-http-mcp-face.md`](../decisions/2026-07-07-ma-native-s4-http-mcp-face.md).

**User decisions (binding):** D1 = **per-tree `/mcp` drive** (a worker drives/reads any session in its spawn tree incl. the root; cross-tree isolated). D2 = **accept-and-document** the token-confidentiality limit against co-resident same-uid workers.

**Run `spec-plan-exec-workflow` from EXEC.** Execute P1→P5 (plan §8): fresh implementer subagent per phase (TDD) + a task reviewer (spec + quality) + pathspec commit on green + next; a final whole-branch adversarial review + two-sided closure before "done".

**Judging axis for every subagent (state it):** long-term-correctness over ROI · never a minimal subset · permissive-by-default · **security-by-default for the credential surface** (unforgeable token-derived identity; honest softened claims) · Role-4 (identity/parent/tree/depth in worker ENV or `metadata["ma:runtime"]`; **never a token in metadata**; no new top-level `SessionObj` fields; never touch `SessionStatus`) · behavior-first with a **cross-agent** oracle (verify from the sibling's/mesh's side, never the worker's self-report).

**Load-bearing correctness (from the closure block — do NOT regress):**
- Auth: **decouple** access-gating (`MA_MCP_TOKEN` optional) from **identity-resolution** (`resolveCaller` always inspects the Bearer, even tokenless-loopback). Identity is **token-derived, re-resolved every request**, NEVER `mcp-session-id`-derived (hijack test uses a POST-INIT request). Confirm in P1 whether `authInfo` or `requestInfo.headers` carries the raw Bearer.
- `ma-peers` config entry + `MA_MCP_WORKER_TOKEN` env are **atomic** (single callback-capable gate) — a non-callback-capable worker gets NEITHER (no dangling `${VAR}` → its own `mcp_servers` don't break). Allowlist mode must also grant `mcp__ma-peers__*`.
- `depthCheck` at the `createSessionInternal` chokepoint via a trusted `callerIdentity?` arg; client `spawn_depth` STRIPPED. 
- Per-tree ownership records the **model** (operator-conn vs worker-tree by `tree_id`); worker-tree peers exempt from `onclose` reap. `tree_id`/`{parent,depth}` persisted in `ma:runtime` (non-secret; token NEVER there). Re-mint token fresh on **both** reawaken spawn sites.

**Disciplines (non-negotiable):**
- **Shared-worktree git — pathspec ONLY:** `git add -- <paths>` / `git commit -m "..." -- <paths>` (`-m` before `--`). NEVER `-A`/`.`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`. Verify `git diff --cached --name-status` (only your files under `claude-remote-3rd/managed-agents-api/`) before each commit; `git log -1`+`git show --name-status HEAD` after. Use the `avoiding-shared-worktree-conflicts` skill.
- **`$0` fake-claude tiers prove wiring; the gated `CCM_LIVE`+redis E2E (P5) is billed but PRE-APPROVED** (all E2E using this project + the real upstream model are pre-approved — run without asking; be judicious). P5 needs a live redis.
- Non-regression: S4's `/mcp` suite + the full `bun test` stay green; the shared-token operator path + `/v1` behavior unchanged.
- **Output in Chinese** to the user; no hard-wrapping prose. git-guard footgun: create doc/brief files with the Write tool, not a bash heredoc.

**On completion:** ADR-039 (token-derived identity + per-tree ownership + mesh-via-inheritance + D1/D2 + softened containment claim, x-ref ADR-038); flip S5 spec Draft→Accepted; README "workers as peers" + env rows; annotate `rc-bridge/README.md:63` (conditional for ma-api workers, rc-bridge still out — don't blanket-retire). S5 is the top of the S0-S5 stack — no S6.
