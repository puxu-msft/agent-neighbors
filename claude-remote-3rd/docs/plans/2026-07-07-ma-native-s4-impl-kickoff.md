# Kickoff — implement S4 (ma-api HTTP MCP face)
# 开工提示词 —— 实施 S4(ma-api HTTP MCP 面)

Copy this into a fresh session to execute the S4 plan. The H3 transport spike is DONE (option (a) proven) — this is implementation, not re-investigation.

将本提示词复制进新会话以执行 S4 计划。H3 传输 spike 已完成(选项 (a) 已证)——这是实施,不是重新调研。

---

You are implementing **S4 — the HTTP MCP server face for ma-api** (`managed-agents-api/`), the fifth module of the native-fidelity uplift. S1/S2/S3 are Accepted & on `main`; **S4's prerequisites are all satisfied.**

**Read first (in order):**
1. Plan: [`docs/plans/2026-07-07-ma-native-s4-plan.md`](./2026-07-07-ma-native-s4-plan.md) — the authoritative build (phases P1–P5, tool surface, auth, quota, seams). **Start here.**
2. Spec: [`docs/specs/2026-07-05-ma-native-http-mcp-face.md`](../specs/2026-07-05-ma-native-http-mcp-face.md) — acceptance A6/A6c/A6s/A6a/A6q/A6t.
3. H3 spike (DONE, don't redo): [`exp/ma-s4-h3-spike/`](../../exp/ma-s4-h3-spike/) — `WebStandardStreamableHTTPServerTransport` is a Bun-fetch drop-in; stateful multi-session works.
4. Precedent (topology INVERTED): [ADR-034](../decisions/2026-07-04-codex-mcp-face.md) + codex-broker `src/mcp/` (`tools.mjs` transport-free descriptor pattern).
5. Handover context: [`docs/plans/2026-07-07-ma-native-handover.md`](./2026-07-07-ma-native-handover.md) §3 (code seams), §5 (disciplines).

**Run `spec-plan-exec-workflow` from the EXEC phase.** Execute P1→P5 in order (§7 of the plan). Per phase: fresh implementer subagent (TDD — test first) + a task reviewer (spec-compliance + code-quality), pathspec commit on green, then next. A final whole-branch adversarial review + two-sided closure before reporting done.

**Judging axis for every subagent (state it explicitly when dispatching):** long-term-correctness over ROI · never a minimal subset · permissive-by-default · Role-4 wire fidelity (SDK `.d.ts`; non-SDK data only inside `metadata["ma:runtime"]` as a JSON string; never new top-level fields; never touch `SessionStatus`).

**Disciplines (non-negotiable):**
- **Shared-worktree git — pathspec ONLY:** `git add -- <paths>` / `git commit -m "..." -- <paths>` (`-m` BEFORE `--`). NEVER `git add -A`/`.`/`-am`, NEVER `reset --hard`/`clean`/`restore`/bare `stash -u` on the shared tree. Verify each commit with `git log -1` + `git show --name-status` (staged set = only your files). Coordinate before shared files. Use the `avoiding-shared-worktree-conflicts` skill.
- **Independent MCP client oracle:** tests drive `/mcp` with an sdk `Client` + `StreamableHTTPClientTransport` AND a raw JSON-RPC oracle for the handshake (NOT ma-api's own caller). Oracle must **discriminate**: `spawn_peer` → `send_and_wait "say <nonce>"` → assert assistant text is **`echo:<nonce>`** (the fake's `echo:` prefix proves an *assistant* emission, not the caller's echoed `user.message`; the nonce proves *this* turn). Verify wire against MCP spec / sdk `.d.ts`, not self-consistent encode↔decode.
- **Two explicit refactors (equal risk, not hidden):** extract `createSessionInternal` (L692-826, ≥9 Response returns → discriminated result + `/v1` envelope-pinned tests) AND `sendTurnInternal` (L933-986, so `send`/`send_and_wait` route through reawaken/echo/validation/armIdle — NOT a shortcut `l.session.send`). Both behavior-preserving, NOT byte-copies. Coordinate before `package.json` + `routes/server.ts` (high-collision shared files).
- **Correctness load-bearers (adversarial-review §10):** `awaitIdleText` gates on `status_idle{end_turn}` only (`requires_action` is also a `status_idle` — add a `respond` gate-answer tool; `spawn_peer` defaults `bypassPermissions`); `subscribeWithBackfill` (attach-first→backfill→dedup) to avoid the subscribe-after-emit race; per-connection ownership on every drive/observe tool; churn-proof **global** spawn quota (not per-`mcpSessionId`) + hibernate-aware slot accounting; auth per-request every-method.
- **`$0` tiers prove wiring (P1–P4). The gated `CCM_LIVE` E2E (P5) is billed but PRE-APPROVED** (2026-07-07 user directive: all E2E using this project + the real upstream model are pre-approved — run without asking; still be judicious about token cost).
- **Non-regression:** the existing `bun test` suite (225 tests) stays green; `/v1/*` untouched; `/mcp` purely additive. The `POST /v1/sessions` extraction into `createSessionInternal` must be byte-equivalent.
- **git-guard footgun:** a doc/brief containing the literal `git add -A` string trips the PreToolUse guard — use the **Write tool**, not a bash heredoc.
- **Output in Chinese** to the user; no hard-wrapping prose.

**On completion:** ADR-038 (co-mount + WebStandard-over-Bun + direct-drive + inverted-topology auth/quota, x-ref ADR-034); flip S4 spec Draft→Accepted with the ADR (spec-owner sign-off); update `managed-agents-api/README.md` (+`/mcp` face, `MA_MCP_TOKEN`/`MA_MCP_SPAWN_QUOTA`/`MA_MCP_MAX_DEPTH` rows) + `docs/ARCHITECTURE.md` (fifth face). S5 (worker identity & peer comms) follows.
