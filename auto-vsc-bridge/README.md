# auto-vsc-bridge

A local **automation bridge** into a single VS Code window.

Any local automation — a Claude Code session, a script, an MCP server — can use it
to (a) drive that *specific* window's VS Code command surface and (b) **spawn and
operate Claude Code sessions** in it. It works because the extension runs *inside*
the window's extension host, where `vscode.commands.executeCommand` reaches the
full command surface and the Claude session subprocess is reachable in-process.

> Design & planned capability surface (unified RPC, events, T1/T2/T3): see
> `DESIGN.md`. Adversarial review synthesis: see `REVIEW.md`.
> This README documents the **current** HTTP endpoints.

## How it works

- Runs in **every window's extension host** (`onStartupFinished`).
- Opens an authenticated **localhost HTTP** endpoint (`127.0.0.1:<random port>`).
- Advertises it via a lockfile `~/.claude/auto-vsc-bridge/<port>.lock` (mode `0600`):

  ```json
  {"port":51234,"token":"…","windowId":"…","exthostPid":3780862,
   "workspaceFolders":["/home/xp/src/neighbors"],"ideName":"Visual Studio Code",
   "remoteName":"wsl","focused":true}
  ```

Cross-platform by design: TCP localhost + token (no OS-specific transport). The
only platform-specific piece is the *keyboard fallback* (`/pressEnter`, Windows
SendKeys); the primary path (stdin injection) is pure Node.

### Knowing which window you are

A Claude session has **no env var** binding it to a window, and Claude's own IDE
lockfiles (`~/.claude/ide/<port>.lock`) carry the *shared* `server-main` pid — so
they only disambiguate by workspace folder. The robust key is the **extension-host
pid**, unique per window. This extension's `process.pid` *is* that pid; a session
finds its own window by walking its process ancestry to the first
`--type=extensionHost` ancestor and matching `exthostPid` in the lockfiles.

### How a prompt is delivered (the send mechanism)

The Claude native tab only **pre-fills** an injected prompt (its webview calls
`setInputText`, never submit). Two delivery paths:

1. **stdin injection — primary, keyboardless** (`/spawnInject`). The Claude
   extension spawns each session as `claude --input-format stream-json …` via a
   call-time `child_process.spawn` whose stdin is a pipe. This extension is in the
   **same Node process**, so it monkey-patches `spawn` (defensively: observe +
   passthrough, only the `native-binary/claude` session) to capture that
   subprocess, then writes the exact stream-json user message to its stdin. No
   keyboard, no foreground. The native UI reflects it because the subprocess runs
   with `--replay-user-messages`. The send is **verified** via the transcript
   (a cwd-scoped content match — the SDK re-stamps message uuids), which also
   yields the new **session id** as a handle.

   Correlation is deterministic: spawns are serialized, the captured subprocess is
   matched to the call **by cwd**, and ambiguity (>1 candidate) **fails loudly**
   rather than guessing — so a prompt never lands in the wrong (or a human's live)
   session.

2. **keyboard — fallback** (`/spawnSession`, `autoSend:true`). Pre-fill + focus +
   Windows SendKeys Enter, gated on the window being focused, verified via the
   transcript. Used when stdin capture is unavailable.

A session's **cwd** = its window's first workspace folder. To spawn into project
X, target/open a window rooted at X.

## HTTP API (current)

All requests require header `x-bridge-token: <token>` (from the lockfile). Bound to
127.0.0.1. Responses use `{ ok, … }`; errors include a `code`.

| Method · path | Body | Effect |
|---|---|---|
| `GET /whoami` | — | `{ windowId, exthostPid, workspaceFolders, focused, captureCapable, … }` |
| `POST /exec` | `{ command, args? }` | `vscode.commands.executeCommand(command, …args)` → `{ ok, result }` |
| `POST /spawnInject` | `{ prompt \| promptFile, sessionId?, newWindow? }` | Open Claude tab + deliver via stdin (primary) |
| `POST /spawnSession` | `{ prompt \| promptFile, autoSend?, newWindow? }` | Open Claude tab + pre-fill (+ keyboard send) |
| `POST /pressEnter` | `{ focus? }` | Test hook: SendKeys Enter (focused window only) |

**`/spawnInject` / `/spawnSession` response `status`:**
`delivered` (sent + verified) · `sent_unverified` · `prefilled` (no autoSend) ·
`not_focused` · `capture_unavailable` · `capture_timeout` · `capture_ambiguous` ·
`replay_unavailable` · `inject_error`. On `delivered`, `sessionId` is the new session handle.
`promptFile` is **confined to the window's workspace** (rejected otherwise).

## Security model

- 127.0.0.1 + per-window random port + **required token** (timing-safe compared),
  lockfile `0600` in a `0700` dir.
- Trust boundary = **same UID**: a process that can read the lockfile (same user)
  can drive the bridge — the same boundary as `~/.ssh`, `~/.aws`,
  `~/.claude/.credentials.json`, shell history, or ptrace. The bridge deliberately
  does **not** expand beyond what a same-UID process already has:
  - `promptFile` and any path-taking method are **confined to workspace roots**
    (realpath; no `../`/symlink escape) — not a new arbitrary-read primitive.
  - request/headers timeouts + oversized-body teardown; generic errors only (no
    stack traces to clients).
- `/exec` (arbitrary command) and stdin injection (arbitrary input to a tool-capable
  agent) are powerful: **do not expose the port beyond loopback**, and clients
  should `GET /whoami` to verify identity before trusting a lockfile (anti-spoof).
- Planned (DESIGN.md): optional `dangerousMethods:false` config to gate
  `exec`/`fs.write`/`session.send` for least-privilege use.

The spawn monkey-patch is strictly defensive (always passthrough; only observes
the Claude session subprocess) and is **restored on deactivate**; the capture table
is bounded. It couples to Claude-extension internals (spawn shape, stream-json
frame) → on a breaking Claude update, capture degrades; `captureCapable` reports it
and clients fall back to the keyboard path.

## Install (dev)

Zero dependencies (Node built-ins + `vscode` API), no build step.

```bash
# package + install into the running VS Code server, then reload/new window
npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository -o auto-vsc-bridge-0.0.1.vsix
"$(ls ~/.vscode-server/bin/*/bin/remote-cli/code | head -1)" --install-extension auto-vsc-bridge-0.0.1.vsix --force
```

Installing activates the bridge **live in all open windows** (no reload needed);
new windows load it automatically. For iterative development, open this folder and
press **F5** (Run Extension) to launch an Extension Development Host without
installing.

> ⚠️ Reloading a window restarts the Claude sessions in it — test in a window you
> aren't depending on.

## Limits

- Cannot reach **other extensions'** webview internals (sandboxed); drives them
  only via commands / the session subprocess.
- The stdin-injection path is coupled to the Claude extension (spawn capture,
  stream-json frame) and to `--replay-user-messages` for UI reflection; degrades
  gracefully to the keyboard path with capability detection.
- Events / richer session ops (`session.list/read/interrupt/close`) and the unified
  RPC interface are **planned** — see `DESIGN.md`.
