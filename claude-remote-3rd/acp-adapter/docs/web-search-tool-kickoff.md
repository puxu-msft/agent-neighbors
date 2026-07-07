# Kickoff — implement the web_search tool for acp-adapter

Paste this into a fresh session at repo root (`/home/xp/src/neighbors`). Work in `claude-remote-3rd/acp-adapter/`.

---

You are implementing a new feature for the ACP adapter: a built-in `web_search` tool. Everything is designed + reviewed to consensus + approved. Do NOT re-brainstorm; follow the plan.

**Read first (in order):**
1. `claude-remote-3rd/acp-adapter/docs/web-search-tool-design.md` — the design of record (approved). Note §3 (the PoC finding: MCP results flatten to text → delivery is markdown text), §8 (the exact wiring call-graph + the stdio-hooks gotcha), §13 (the review record).
2. `claude-remote-3rd/acp-adapter/docs/web-search-tool-plan.md` — the TDD phase plan you will execute (Phase 0→5).
3. `claude-remote-3rd/acp-adapter/exp/websearch-poc/probe.ts` — the PoC that grounds the design (why text, not resource_link).

**Absolute constraints (this repo shares one git worktree with other live sessions):**
- Commit with PRECISE pathspecs only: `git add -- <paths>` then `git commit -- <paths>` (or `git commit -F <msgfile> -- <paths>`). NEVER `git add -A` / `git add .` / `git commit -am`. Verify `git diff --cached --name-status` shows ONLY your files before each commit.
- NEVER `git reset --hard` / `git clean` / bare `git stash -u` on the shared tree.
- One conventional commit per green phase. Run tests with `bun test` from `claude-remote-3rd/acp-adapter/` (NOT `node --test`).
- The reducer (`src/reducer/`) is NOT touched by this feature.

**Method:** TDD — write the failing test first, implement, green, commit. Follow the plan's phases:
- **Phase 0:** `bun add duck-duck-scrape`; probe that it imports + returns rows under BOTH bun and node; if it fails a required runtime, build the DDG provider on the hand-rolled `fetch` fallback instead (design §5). Delete the probe.
- **Phase 1:** `SearchProvider` + DuckDuckGo/Tavily/Brave providers, injectable client seam, fixtures from each vendor's documented shape, unit tests (incl. the DDG block-vs-empty → THROW case, design §5 / review NEW-ISSUE-B).
- **Phase 2:** the `web_search` tool (`createSdkMcpServer`/`tool`), markdown formatting, `isError` fencing, and **wire the `timeoutMs`** (AbortController + setTimeout + finally — do NOT leave it unwired; add a timeout unit test). Unit tests (behavior, not template byte-pins).
- **Phase 3:** env config + fail-closed validation (unknown `CLAUDE_ACP_WEB_SEARCH` → hard error, NOT silent-off), unit tests.
- **Phase 4:** `buildWebSearchMcp` + wiring via `ServerHooks.mcpServers` → `createLocalQueryFactory(sdk, hooks?.mcpServers)`. **Critical (review NEW-ISSUE-A):** `frontend/stdio.ts` currently builds `hooks` only under telemetry — widen it to telemetry OR web_search (construct `{pipeline: telemetry?.pipeline, transport:"stdio", mcpServers}`), else the primary acceptance gate silently fails. In `server.ts`, build `buildWebSearchMcp` ONCE at `buildServer` scope (not per-connection). Wiring unit tests.
- **Phase 5:** `scenarios/websearch-smoke.ts` real-claude gate (billed, NOT CI — run once, isolated CLAUDE_CONFIG_DIR/cwd). **Split the assertion:** (a) the `mcp__websearch__web_search` tool_call frame appears = real acceptance-1 (robust to a blocked IP); (b) non-empty markdown = best-effort (may be empty/isError from a datacenter IP). Then README + reconcile the `enrichment-smoke.ts`/reducer dormant-web_search comments.

**Verify/closeout (do NOT skip — this repo enforces it):**
- Full `bun test` green.
- Dispatch an independent adversarial **code-review** subagent over the merged feature; specify the judging axis (long-term correctness, feasibility, security-as-advisory, NOT ROI/YAGNI-cutting); close the loop (return to the same reviewer until AGREED), then a holistic merged-state pass.
- Update `docs/web-search-tool-design.md` Status → SHIPPED with commit SHAs; update the design/plan roadmap; mark 方案 1 external passthrough shipped.

If you hit a hard fork / new situation not covered by the design, STOP and ask the user; otherwise proceed through the phases without pausing between clear steps.
