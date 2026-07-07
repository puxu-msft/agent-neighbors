# Kickoff — S4 HTTP MCP server face for ma-api
# 开工 —— ma-api 的 S4 HTTP MCP server 面

> Paste this into a fresh session to pick up S4. / 粘贴到新会话以接手 S4。

---

You are continuing the **ma-api native-fidelity uplift** (S0–S5). S1 + S3 + S2 are Accepted & implemented (ADR-035 / 036 / 037), on `main`, suite green. **Your module is S4 — the HTTP MCP server face.** S4's prerequisites (S1/S3/S2) are all satisfied.

**First, read (in order):**
1. [`docs/plans/2026-07-07-ma-native-handover.md`](./2026-07-07-ma-native-handover.md) — full state, measured billed-probe facts, code seams, disciplines. **Start here.**
2. [`docs/specs/2026-07-05-ma-native-http-mcp-face.md`](../specs/2026-07-05-ma-native-http-mcp-face.md) — the S4 spec (Draft). Its §5 (transport H3), §6 (acceptance A6/A6c/A6s/A6a/A6q/A6t), §7 (test strategy), §8 (open questions).
3. [`docs/specs/2026-07-05-ma-native-fidelity-index.md`](../specs/2026-07-05-ma-native-fidelity-index.md) — S0 north star + cross-module acceptance table.
4. Precedent to align with (topology INVERTED — see handover §4): codex-broker's MCP face, [ADR-034](../decisions/2026-07-04-codex-mcp-face.md) + spec [`2026-07-04-codex-mcp-subagent-face.md`](../specs/2026-07-04-codex-mcp-subagent-face.md).

**Then run `spec-plan-exec-workflow` starting from PLANNING** (the spec is Draft; do NOT jump to code):

- **Plan-time feasibility spike FIRST — H3 transport (load-bearing, do NOT assume):** ma-api serves via a Bun `fetch`-handler (`main.ts:64` `Bun.serve({fetch: app.fetch})`); `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport` is built around Node `http.*` — **not a drop-in**. Prove which of (a) Bun `Request/Response` ↔ sdk-transport adapter, (b) hand-rolled Streamable-HTTP JSON-RPC framing, (c) Node-compat shim actually completes an `initialize` + `tools/list` + `tools/call` handshake from an **independent** MCP client against the Bun-hosted `/mcp` (that's acceptance A6t). Settle this before committing the transport.
- **Honor the inverted topology:** S4 is shared / multi-client / remote / authenticated (unlike codex's per-session single-client stdio no-auth face). Plan `MA_MCP_TOKEN` (A6a — loopback works without it, wrong token rejected), per-client session scoping, and a **per-client/per-tree `spawn_peer` quota** (A6q — beyond the global `maxSessions=1000`; blocks the recursive fork-bomb S5 A7p depends on).
- **`spawn_peer` convenience:** default toolset, `cwd = caller's project`, config inherited from server (S3 permissive); one worker call births a same-project peer. Decide auto-mint-throwaway-agent/env vs pre-created (leaning convenience mint + explicit override).
- **`send_and_wait`** returns completed-turn assistant text synchronously, durable over long gaps via S2 reawaken (A6s). Ship both sync + async-subscribe, `send_and_wait` primary.
- **Test strategy:** behavior-first with an **independent MCP client** as oracle (sdk or raw JSON-RPC, NOT ma-api's own caller) — `spawn_peer` → `send_and_wait "say X"` → assert assistant text contains X. `$0` fake-claude tier for wiring; a gated `CCM_LIVE` E2E for a real peer turn. Verify wire against MCP spec / sdk `.d.ts`, not self-consistent encode↔decode.

**Disciplines (from handover §5, non-negotiable):**
- Shared-worktree git: **pathspec-only** (`git add -- <paths>`, `-m` before `--`), NEVER `-A`/`-am`/`reset --hard`/`clean`/`restore`/bare `stash -u`; verify each commit with `git log -1` + `git show --name-status`; coordinate before shared files. Use the `avoiding-shared-worktree-conflicts` skill for command-level how-to.
- **Adversarial subagent review at every boundary** (spec→plan→exec) + **two-sided closure** (same reviewer confirms AGREED-RESOLVED); never self-certify; never `ExitPlanMode` on an un-reviewed fix.
- **subagent-driven implementation:** fresh implementer per task (TDD, pathspec commit) + task reviewer + final whole-branch review; guide them with the user's axis (long-term-correctness over ROI, never-minimal-subset, permissive-default).
- **Billed `CCM_LIVE` probes only on user approval** (they cost tokens — ask first).
- **Role-4 wire fidelity:** SessionObj faithful to SDK `.d.ts`; non-SDK data inside `metadata["ma:runtime"]` as a JSON string; never new top-level fields; never change `SessionStatus`.
- **Output in Chinese** to the user; no hard-wrapping prose.
- **git-guard footgun:** creating a doc/brief that contains the literal `git add -A` string trips the PreToolUse guard — use the **Write tool**, not a bash heredoc.

**Deliverables for S4 (mirror S1/S2/S3):** an ADR (next free number after 037), a plan + kickoff in `docs/plans/`, the S4 spec flipped to Accepted on completion, living-doc updates to `managed-agents-api/README.md`, and the implementation on `main` with the suite green. S5 (worker identity & peer comms) follows S4.

Begin by reading the handover, then the S4 spec, then propose the S4 plan (starting with the H3 spike) for review.
