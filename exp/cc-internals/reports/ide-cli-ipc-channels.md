# IDE ↔ CLI IPC channels — PoC results + proxy feasibility

> Part of `exp/cc-internals/` — this session's reverse-engineering of Claude Code internals. Scripts cited as `../tools/…` live in this item. Raw extracted data and large capture artifacts (`refs/claude-code-2.1.175/…` — `bundle.js`, `strings-n6.txt`, `*.raw`, `*.jsonl`, `*.log`) are **local-only / gitignored** (proprietary-derived); regenerate them with the tools. Builds: CLI 2.1.175 (static extract + live capture; the static binary was the file mislabeled `2.1.92`, since corrected).

Empirical mapping (live builds: CLI 2.1.175, extension 2.1.178) of how the VSCode extension and
the `claude` binary communicate, which channel carries busy/idle, and whether a local IPC proxy can
intercept it. Scripts: `../tools/fake-ide.mjs`, `../tools/cli-proxy.mjs`, `../tools/pty-capture.py`.

## Three distinct channels (don't conflate them)

| # | Channel | Transport | Carries | Busy/idle here? |
|---|---------|-----------|---------|------------------|
| 1 | **IDE integration** | WebSocket + MCP, discovered via `~/.claude/ide/<port>.lock` (+ `$CLAUDE_CODE_SSE_PORT`) | editor tools (`mcp__ide__getDiagnostics`, `openDiff`), `ide_connected`, selection | **No** |
| 2 | **Local agent (panel)** | agent-sdk **spawns the CLI**, stdio **stream-json** (`--output-format stream-json --input-format stream-json`) | `system` / `assistant` / `result` / `user` events + hooks | **Yes — derivable** (`result` = idle) |
| 3 | **Cloud managed-agents** | HTTPS `/v1/sessions/<id>/events?beta=true` (`anthropic-beta: managed-agents-…`) | `session.status_running/idle/rescheduled/terminated`, `agent.*` | **Yes — named events** (remote) |

The `session.status_*` events I cited last turn belong to **channel 3 (cloud)**, not the local CLI.
That corrects my earlier "be the IDE to get session.status" advice — wrong twice: the IDE channel
(#1) carries no status, and `session.status_*` aren't a local-CLI thing at all.

## PoC 1 — "play IDE" (`fake-ide.mjs`): channel #1 works, but no status

A permissive WS MCP server + lockfile + `$CLAUDE_CODE_SSE_PORT`; launched the real CLI at it. The
CLI connected and ran the full handshake (captured in `refs/claude-code-2.1.175/tools/fake-ide-frames.log`):

```
open  (auth = our token, echoed in x-claude-code-ide-authorization header)
→ initialize           clientInfo: claude-code 2.1.175, protocol 2025-11-25
← initialize result
→ notifications/initialized
→ ide_connected        {pid: 4171466}
→ tools/list / prompts/list / resources/list
→ close
```

Verdict: the IDE channel is the **editor exposing MCP tools to the CLI** (the CLI is the MCP
*client*). It does **not** stream agent busy/idle. Playing IDE is real and easy, but useless for
liveness. (It IS useful for other things: you become the editor the CLI calls for diffs/diagnostics.)

## PoC 2 — stdio-tee proxy (`cli-proxy.mjs`): channel #2, the real MITM

The agent-sdk spawns `options.pathToClaudeCodeExecutable` with stream-json. Point that (or shim
`PATH`) at `cli-proxy.mjs`: it `exec`s the real binary, tees both directions, derives busy/idle.
Driving a real turn through it:

```
[proxy] BUSY (user-input)
[proxy] IDLE (result:success 3187ms)
[proxy] EXIT (code=0)
```

Captured wire (`cli-proxy.out.jsonl`): `system:hook_started…` → `system:init` → `assistant` →
`result`. **`result` = turn done = idle**; first activity after input = busy. Full fidelity,
transparent passthrough, exit code preserved. This is the correct, feasible local IPC proxy.

> stream-json vocabulary verified by direct drive (`claude --print --output-format stream-json
> --input-format stream-json`): only `system` / `assistant` / `result`. No `session.status_*`,
> no `agent.*` — those are channel #3 (cloud).

## Proxy feasibility matrix

| Want to intercept | How | Feasible? |
|---|---|---|
| Local agent events + busy/idle (panel sessions) | **stdio-tee wrapper** at `pathToClaudeCodeExecutable` / PATH shim (`cli-proxy.mjs`) | **Yes** — demonstrated |
| Terminal busy/idle (CLI in a terminal) | parse **OSC 0 title glyph** from the pty (`pty-capture.py`) | **Yes** — demonstrated |
| IDE editor traffic (diffs/diagnostics/selection) | **WS proxy**: own lockfile/`$CLAUDE_CODE_SSE_PORT` → forward to real ext server | Yes (server is on a known localhost port; authToken is in the lockfile, plaintext) |
| `session.status_*` named events | they're **cloud** (`/v1/sessions/<id>/events`) → would need a **TLS MITM** of api.anthropic.com | Not a local IPC; out of scope for a local proxy |

## How to actually insert the local proxy into the real extension

The agent-sdk resolves the executable from `options.pathToClaudeCodeExecutable` (errors:
"Claude Code executable not found at ${e}. Is options.pathToClaudeCodeExecutable set?"). Options,
least invasive first:
1. **PATH shim** — put a `claude` wrapper earlier on the extension host's `PATH` that calls
   `cli-proxy.mjs <real> "$@"`. Works if the SDK resolves via PATH.
2. **Settings** — if the extension exposes a CLI-path setting (check
   `claude-code-settings.schema.json`), point it at the wrapper.
3. **Env** — `CLAUDE_CODE_ENTRYPOINT` is set to `sdk-ts` by the SDK; not a path override, but a
   marker confirming the spawn path. No documented path-override env was found.

All of this is the **semi-internal** integration surface (version-dependent, no public-API
guarantee). Re-verify against the live build before relying on it.
