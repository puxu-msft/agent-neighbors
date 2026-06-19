# auto-vsc-bridge

An extension that exposes a single VS Code window as a local automation endpoint.

Any local automation — a Claude Code session, a script, an MCP server — can use it
to (a) drive *that specific* window's VS Code command surface and (b) **spawn and
operate Claude Code sessions** in it. The power comes from running *inside* the
extension host: `vscode.commands.executeCommand` reaches the full command surface,
and the Claude session subprocess is reachable in-process (stdin injection).

> 中文: [README.md](README.md). Design & full capability surface (handle model,
> events, T1/T2/T3): see [DESIGN.md](DESIGN.md). Adversarial review synthesis: see [REVIEW.md](REVIEW.md).
> This README documents the live `/rpc` interface.

## How it works

- Runs in **every window's extension host** (`onStartupFinished`).
- Opens an authenticated **localhost HTTP** endpoint (`127.0.0.1:<random port>`).
- Advertises it via a lockfile `~/.claude/auto-vsc-bridge/<port>.lock` (mode `0600`):

  ```json
  {"port":51234,"token":"…","windowId":"…","exthostPid":3780862,
   "workspaceFolders":["/home/xp/src/neighbors"],"ideName":"Visual Studio Code",
   "remoteName":"wsl","focused":true}
  ```

  It lives in `~/.claude/` so an **external client can discover it cross-process**:
  the extension's own data dir (`globalStorageUri`) is a VS Code-internal path that
  varies by remote/desktop/flavor and isn't externally predictable; `~/.claude/` is
  stable and **mirrors Claude Code's own IDE-lock convention**
  (`~/.claude/ide/<port>.lock`), so a CC-session client finds it with zero config.
  (A configurable lock dir is **planned**.)

Cross-platform: TCP localhost + token, no OS-specific transport. The only
platform-specific piece is the **keyboard fallback** (`/pressEnter`, Windows
SendKeys); the primary path (stdin injection) is pure Node.

### Knowing which window you are

A Claude session has **no** env var binding it to a window, and Claude's own IDE
lockfiles (`~/.claude/ide/<port>.lock`) carry the *shared* `server-main` pid — so
they only disambiguate by workspace. The robust key is the **extension-host pid**
(unique per window). This extension's `process.pid` *is* that pid; a session walks
its own process ancestry to the first `--type=extensionHost` ancestor and matches
`exthostPid` in the lockfiles to identify its window unambiguously.

### How a prompt is delivered (the send mechanism)

The Claude native tab only **pre-fills** an injected prompt (its webview calls
`setInputText`, never submit). Two delivery paths:

1. **stdin injection — primary, keyboardless** (`deliver:"inject"`). The Claude
   extension spawns each session as `claude --input-format stream-json …` via a
   call-time `child_process.spawn` whose stdin is a pipe. This extension is in the
   **same Node process**, so it monkey-patches `spawn` (defensively: always
   passthrough, only *observe* the `native-binary/claude` session subprocess) to
   grab that stdin and write the exact stream-json user message the webview would.
   No keyboard, no foreground. The native UI reflects it because the subprocess
   runs with `--replay-user-messages`. The send is **verified** via the transcript
   (a cwd-scoped content match — the SDK re-stamps message uuids), yielding the new
   **sessionId** as a handle.
   - Correlation is deterministic: spawns are serialized, capture is matched to the
     call **by cwd**, and ambiguity (>1 candidate) **fails loudly** rather than
     guessing — a prompt never lands in the wrong (or a human's live) session.

2. **keyboard — fallback** (`deliver:"keys"`). Pre-fill + focus + Windows SendKeys
   Enter, gated on the window being focused, verified via the transcript. Used when
   stdin capture is unavailable.

A session's **cwd** = its window's first workspace folder. To spawn into project X,
spawn in a window rooted at X.

## RPC API

Single entry: **`POST /rpc`** with body `{ method, params }`. Auth header
`x-bridge-token: <token>` (from the lockfile); bound to 127.0.0.1.

Envelope: `{ ok:true, result }` or `{ ok:false, error, code }`. `ok` means the RPC
**dispatched** — for action methods the *effect* is in `result.status` /
`result.delivered` (**never infer the effect from `ok`**). Error `code` is a closed
enum: `unauthorized · unknown_method · bad_params · command_failed ·
session_not_found · capture_unavailable · replay_unavailable · forbidden · internal`.

| method | params | result |
|---|---|---|
| `info` | — | `{ version, claudeExtension:{sessionCapture}, window:{…}, methods:{…schema} }` (self-describing) |
| `command.exec` | `{ command, args? }` | `executeCommand(...)`; args marshalled (`{$uri}`/`{$range}`/`{$position}` → vscode types) |
| `command.list` | `{ filter? }` | `{ commands[], total, truncated }` |
| `window.whoami` | — | `{ windowId, exthostPid, workspaceFolders, focused, captureCapable }` |
| `window.state` | — | `{ focused, activeEditor, tabs[] }` |
| `session.spawn` | `{ prompt\|promptFile, deliver?, newWindow?, cwd?, sessionId? }` | `{ handle, sessionId?, pid, status }` |
| `session.send` | `{ handle, text }` | `{ handle, status, delivered, sessionId }` — follow-up turn (stdin) |
| `session.list` | — | `{ sessions:[{ handle, pid, cwd, sessionId, via, alive }] }` |
| `session.get` | `{ handle }` | resolve a handle |

**Session handle model:** `session.spawn` mints a stable opaque `handle`; the
`sessionId` (transcript name) is **late-bound** (exists only after the first send)
and nullable; `pid` is an attribute, not a key. All `session.*` key on `handle`.

**`deliver`** (`session.spawn`): `"inject"` (default — keyboardless stdin) · `"keys"`
(pre-fill + Enter, needs the window focused) · `false` (pre-fill only). Degrades
`inject`→`keys` when capture is unavailable.

**Delivery `status`:** `delivered` (sent + verified) · `sent_unverified` ·
`prefilled` · `not_focused` · `capture_unavailable` · `capture_timeout` ·
`capture_ambiguous` · `replay_unavailable` · `inject_error`. On `delivered`,
`sessionId` is the session's transcript id.

`promptFile` is **confined to the window's workspace** (rejected otherwise).

> **Legacy endpoints** (`/whoami`, `/exec`, `/spawnInject`, `/spawnSession`,
> `/pressEnter`) remain as thin shims over the same logic during client migration;
> **prefer `/rpc`**.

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
- Powerful methods (`command.exec`, `session.send`) are gated by the setting
  **`auto-vsc-bridge.dangerousMethods`** (default on) → set `false` for
  least-privilege. `command.exec` (arbitrary command) and stdin injection (arbitrary
  input to a tool-capable agent) are powerful: **do not expose the port beyond
  loopback**; clients should `window.whoami`-verify before trusting a lockfile
  (anti-spoof).
- The spawn monkey-patch is strictly defensive (always passthrough; only observes
  the Claude session subprocess) and is **restored on deactivate** (only if we're
  still the current spawn — never clobbering a foreign wrapper); the capture table is
  bounded. It couples to Claude-extension internals (spawn shape, stream-json frame)
  → if a Claude update breaks capture it degrades, `captureCapable` reports it, and
  clients fall back to the keyboard path.

### Known limitation (X1)

A same-window, same-cwd **human/restored** session whose subprocess spawns >~150ms
after our `editor.open` can slip the capture settle-window and be mis-injected.
Bulletproof per-spawn correlation is **unavailable** (`editor.open`'s sessionId is
empirically not plumbed to the subprocess argv). Not triggered by the orchestration
use case (programmatic fresh windows). See [REVIEW.md](REVIEW.md).

## Install (dev)

Zero dependencies (Node built-ins + `vscode` API), no build step.

```bash
# package + install into the running VS Code server, then reload / open a new window
npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository -o auto-vsc-bridge-0.0.1.vsix
"$(ls ~/.vscode-server/bin/*/bin/remote-cli/code | head -1)" --install-extension auto-vsc-bridge-0.0.1.vsix --force
```

Installing activates the bridge **live in all open windows** (no reload needed); new
windows load it automatically. For iterative development, open this folder and press
**F5** (Run Extension) to launch an Extension Development Host without installing.

> ⚠️ Reloading a window restarts the Claude sessions in it — test in a window you
> aren't depending on.
> ⚠️ Already-open windows keep their **loaded (old) code** until reloaded; only new
> windows get new code.

## Limits

- Cannot reach **other extensions'** webview internals (sandboxed); drives them only
  via commands / the session subprocess.
- The stdin-injection path is coupled to the Claude extension (spawn capture,
  stream-json frame) and to `--replay-user-messages` for UI reflection; degrades
  gracefully to the keyboard path via capability detection.
- `session.interrupt/read/close`, `GET /events` (jsonl-watch), and a configurable
  lock dir are **planned** — see [DESIGN.md](DESIGN.md).
