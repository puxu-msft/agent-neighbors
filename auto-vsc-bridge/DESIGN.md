# auto-vsc-bridge — DESIGN v2 (implementation spec)

> v2 folds in the 3-round adversarial review consensus (see `REVIEW.md`). It is the
> target for the unified-RPC refactor. Status: ✅ proven · 🔧 to build · ⏸ planned.

## 1. Positioning

A per-window, token-authenticated **localhost automation bridge** that lets local
automation (Claude sessions, scripts, MCP) drive a *specific* VS Code window and
**spawn/operate Claude sessions** in it. Power comes from running *inside* the
extension host: `executeCommand` reaches the whole command surface, and the Claude
session subprocess is reachable in-process (stdin injection).

## 2. Capability tiers

- **T0 universal** — `command.exec`/`command.list`: any VS Code command (~the bulk
  of an extension's power). ✅
- **T1 typed API** — only where `command.exec` *cannot* return structured data or
  accept a rich arg: `window.state`, `workspace.*`, `editor.applyEdit`,
  `window.pick/input`. (Cut redundant wrappers: `editor.openDiff/revealRange`,
  `window.showMessage` → use `command.exec`.) 🔧
- **T2 session orchestration** — `session.spawn/send/list/get` (+ later
  `interrupt/read/close`): the unique value-add via subprocess capture. ✅spawn/send
- **T3 reactive** — `GET /events` (SSE) sourced from **jsonl transcript watching**
  (NOT live stdout — the SDK already consumes stdout). ⏸

## 3. Transport & envelope

- **Single entry** `POST /rpc` body `{ method, params }`.
- **Envelope** `{ ok:true, result }` or `{ ok:false, error, code }`. `ok` = RPC
  dispatched; for action methods the *effect* is in `result.status`/`result.delivered`
  (never infer effect from `ok`).
- **Error `code`** is MANDATORY on `ok:false`, closed enum:
  `unauthorized · unknown_method · bad_params · command_failed · session_not_found ·
   capture_unavailable · replay_unavailable · extension_contract_mismatch · internal`.
  Transport faults (401, malformed JSON, oversize) use HTTP status; app faults use
  HTTP 200 + `ok:false` + `code`. No stack traces to clients.
- **Auth** `x-bridge-token` header (timing-safe). Bound 127.0.0.1, random port,
  lockfile `0600`. SSE auth via short-lived **ticket** (`POST` for a ticket with the
  header; `GET /events?ticket=`) — token never in a URL.
- **Discovery** `info` self-describes (below).

## 4. Identity model (handle-based) — closes review C3/M4/L2

A session's `sessionId` (jsonl name) **does not exist until its first message is
sent**, and pid is reused. So the bridge mints a stable opaque **`handle`** at spawn
and keys all `session.*` on it. `sessionId` is a *late-bound, nullable attribute*.

```
sessions: Map<handle, { handle, pid, cwd, windowId, sessionId|null, spawnedAt, via }>
```
- `session.spawn` → `{ handle, pid, sessionId|null, windowId, status }`.
- `session.get {handle}` → resolves current `{ pid, cwd, sessionId, alive }` (fills in
  sessionId once the transcript appears).
- `session.send {handle, text}` / `session.list` key on `handle`. `pid` is an
  attribute, never a key. Event frames carry `handle`.

## 5. Method catalog

`info()` → `{ name, version, claudeExtension:{ sessionCapture:"ok"|"degraded" }, window:{ windowId, exthostPid, workspaceFolders, focused }, methods:{ <name>:{ params, returns, tier, status } } }`  🔧 (schema, not a bare list)

**command.***  
- `command.exec {command, args?}` → executeCommand result. Args **marshalled**: a
  value `{$uri:"/p"}`→`Uri.file`, `{$range:[l,c,l,c]}`→`Range`, `{$position:[l,c]}`→
  `Position`; plain JSON otherwise. ✅(exec) 🔧(marshalling)
- `command.list {filter?}` → `string[]` (`getCommands(true)`, filtered; cap/paginate). 🔧

**window.***  
- `window.whoami` → live window identity (incl. `captureCapable`). ✅
- `window.state` → `{ focused, activeEditor?, tabs[] }`. 🔧

**workspace.*** (paths confined to workspace roots) 🔧  
- `workspace.folders` · `getConfig/updateConfig` · `findFiles` · `openFile {path,selection?}` · `fs.read/list/stat` (·`fs.write` gated).

**session.***  
- `session.spawn {cwd?, newWindow?, prompt?, deliver?}` → `{ handle, sessionId?, pid, status }`.
  `deliver:"inject"|"keys"|false` (default `"inject"`). cwd: target/open a window
  rooted at cwd (multi-window → client opens via `code --new-window`). ✅
- `session.send {handle, text}` → inject a follow-up user turn (idle-gated). ✅(inject) 🔧(idle gate)
- `session.list` → `[{ handle, pid, cwd, sessionId?, alive }]`. 🔧
- `session.get {handle}` → resolve. 🔧
- `session.interrupt/read/close {handle}` ⏸ (interrupt frame must be captured first).

## 6. Security (TCP+token, cross-platform)

Trust boundary = **same UID** (= `~/.ssh`/credentials/ptrace). Bridge must not expand
beyond that: path-taking methods **confined to workspace roots** (realpath); `exec`/
`fs.write`/`session.send` gated by config `dangerousMethods` (default on); request/
headers timeouts + oversize teardown; generic errors. Clients `whoami`-verify a lock
before trusting it (anti-spoof). Spawn patch defensive (passthrough; restore on
deactivate; identity-checked unpatch). 🔧(config gate)

## 7. Known limitation (X1)

Same-window, same-cwd **human** session spawning >~150ms after our `editor.open` can
slip the capture settle-window (bulletproof per-spawn correlation unavailable —
`editor.open`'s sessionId isn't plumbed to argv). Not triggered by the orchestration
use case (programmatic fresh windows). Tracked.

## 8. Limits

No reach into other extensions' webview internals; T2 coupled to Claude-ext internals
(degrades via `captureCapable` → keyboard fallback); events from jsonl, not live
stdout.

## 9. Refactor order

1. `/rpc` dispatcher + envelope + error codes + method registry + `info` schema;
   migrate `command.exec` (+marshalling), `window.whoami`, `session.spawn`
   (=current spawnInject/spawnSession unified by `deliver`), keep proven send logic.
2. handle model + `session.list/get/send`.
3. T1 (`command.list`, `window.state`, `workspace.*`) + `dangerousMethods` gate.
4. T3 `GET /events` (jsonl-watch) + ticket auth.
5. client `/spawn-session` slash command + window discovery; neighbors integration.
Keep legacy `/exec /whoami /spawnInject /spawnSession` working during step 1 (thin
shims onto the registry) to avoid a flag-day; drop once the client migrates.
