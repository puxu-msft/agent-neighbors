# 03 — Resume / replay: bringing a cloud session back to local

> Build: `claude-code-2.1.191`. Refs into `refs/claude-code-2.1.191/app.pretty.js`. Core bodies:
> [`extracts/01-bGt-core-module.js`](../extracts/01-bGt-core-module.js).

Resume is the cloud→local direction: take a session that ran (or is running) in a cloud environment and
reconstitute it in the local terminal — check out the branch the cloud agent built, replay its
conversation, and continue. Three entry points funnel into the same core (`teleportResumeCodeSession`
`kWe`).

## Entry points and routing

The CLI parses both flags at startup (`app.pretty.js:416851`):
```js
let ie = a.teleport ?? null,            // --teleport [session]   → RESUME
    Se = a.cloud ?? a.remote,           // --cloud / --remote     → CREATE/ATTACH
    ue = Se === true ? "" : Se ?? null;
```
`B9l` (331852) rejects combining `--cloud` with `--print`/`--continue`/`--resume`/`--teleport`/`ssh`/etc.
(*"both select a remote backend; pick one"*). Main dispatch is the branch `else if (a.resume || a.fromPr
|| ie || ue !== null)` at `417392`:

- **`--cloud <desc>`** (create) or **`--cloud <id|url>`** (attach) → `wgo`/`attachRemote`; gated on
  `tengu_remote_backend`. Non-interactive create prints `Resume with: claude --teleport <id>`.
- **`--teleport`** (`417457`), two sub-modes:
  - **bare** (`ie === true|""`) → interactive picker: `tengu_teleport_interactive_mode`, mounts
    `TeleportResumeWrapper` (`HTc`, source `"cliArg"`).
  - **direct id** (`typeof ie === "string"`) → `tengu_teleport_resume_session {mode:"direct"}`, fetch
    metadata `Qge(ie)`, validate repo `uGn` (offer mismatch dialog if needed), `validateGitState`, then
    `teleportWithProgress(hs, ie)` and `setTeleportedSessionInfo({sessionId})`.
- **`-p --teleport <id>`** (print/non-interactive, `414836`): requires an explicit string id (*"No
  session ID provided for teleport"*), runs `validateGitState` → `teleportResumeCodeSession` →
  `checkOutTeleportedSessionBranch` → `processMessagesForTeleportResume`; failure exits 1. Analytics
  `tengu_teleport_print`.
- **`/teleport`** (alias `tp`, slash command `NIf` at `410454`): in-REPL, mounts `TeleportResumeWrapper`
  with `source:"localCommand"`; on complete `applyMessageOp({type:"replace-all", messages})`. Gated on
  `To() && allow_remote_sessions`.

## `teleportResumeCodeSession` (`kWe`) — the resume core

`app.pretty.js:217999`. Steps:
1. Gates: `jl()` first-party, `allow_remote_sessions`, `dGn()` OAuth token (API key insufficient →
   `tengu_teleport_resume_error {no_access_token}`), `t2()` org UUID.
2. `progress?.("validating")` → fetch metadata `Qge(e)` → **repo validation** `uGn`.
3. On `match`/`no_repo_required` continue; otherwise throw an actionable error (see below).
4. `return teleportFromSessionsAPI(id, org, token, progress, sessionMeta)`.

### Repo validation — `validateSessionRepository` (`uGn`)
Compares the **local** repo (`F$()` → `{host,owner,name}`) against the session's `git_repository` source
(parsed via `_se`/`PNe`), case-insensitive, port-stripped:
- `no_repo_required` — session has no git source, or not in a git dir with no requirement.
- `not_in_repo` — session needs repo X, local cwd isn't a git repo → *"You must run claude --teleport
  {id} from a checkout of {X}."* (`tengu_teleport_error_repo_not_in_git_dir_sessions_api`).
- `mismatch` — local repo ≠ session repo → *"… from a checkout of {X}. This repo is {Y}."*
  (`tengu_teleport_error_repo_mismatch_sessions_api`).
- `match` — proceed.

The interactive flow surfaces `not_in_repo`/`mismatch` as the **`TeleportRepoMismatchDialog`** (`zim`,
`409197`, title *"Teleport to Repo"*): it scans for local checkouts of the target repo, offers *"Use
{path}"* options (re-validating each on selection), and `process.chdir`es into the chosen one; if none
exist it tells the user to run from a checkout.

## `teleportFromSessionsAPI` (`KWa`) — fetch the log

`app.pretty.js:218113`. Fetches the full session event log via **two paths**, with trusted-device support:
1. **v2** — `G5a`: `GET /v1/code/sessions/{id}/teleport-events`, cursor-paginated (`limit:1000`, page cap
   100), headers include optional `X-Trusted-Device-Token`. Returns each event's `payload`. 401 → re-login,
   403 `untrusted_device` → *"requires a trusted device. Run /login to enroll."* Analytics
   `api_teleport_events_fetch`, `teleport_events_*`.
2. **fallback** — `j5a`: if v2 returns null, `GET /v1/session_ingress/session/{id}` → generic `ogo`
   loader → `{loglines}`.

It then filters to renderable, non-sidechain messages (`I5(p) && !p.isSidechain`) and extracts the branch
via `hTn` (`88502`):
```js
hTn(e) = e.session_context.outcomes?.find(o => o.type==="git_repository")?.git_info?.branches[0]
```
Returns `{log, branch}`. 404 → *"{id} not found. Run /status…"* (`tengu_teleport_error_session_not_found_404`).

## `checkOutTeleportedSessionBranch` (`_Gt`) — land the branch

`app.pretty.js:217973`. Given the cloud branch:
1. Log current branch (`Current branch before teleport: '…'`).
2. Validate branch name (`Aoe`); reject *"Invalid branch name from cloud session"*.
3. `git fetch origin {branch}:{branch}` (with ref fallback) → `oBp`.
4. `git checkout {branch}`, falling back to `checkout -b {branch} --track origin/{branch}`, then
   `checkout --track origin/{branch}` → `iBp`. Failure → `tengu_teleport_error_branch_checkout_failed`.
5. Set upstream to `origin/{branch}` if it exists → `sBp`.
Returns `{branchName, branchError}` (errors are captured, not thrown — resume can proceed branch-less).

## `processMessagesForTeleportResume` (`yGt`) — replay

`app.pretty.js:217970`:
```js
yGt(log, branchError) = [ ...gGt(log), tBp(), eBp(branchError) ]
```
- `gGt(log)` — the deserialized cloud conversation history.
- `tBp()` — a meta banner: *"This session is being continued from another machine. Application state may
  have changed. The updated working directory is {cwd}"*.
- `eBp(branchError)` — *"Session resumed"* (suggestion) on success, or *"Session resumed without branch:
  {err}"* (warning) if the checkout failed.

## Interactive progress UI

`teleportWithProgress` (`Edm`, `415522`) + `TeleportProgress` (`Zxc`) render a four-row checklist with a
spinner (`◐◓◑◒`) under header *"⟳ Teleporting session…"*, driven by the `progress` callback `kWe` accepts:
`validating` → `fetching_logs` → `fetching_branch` → `checking_out`. `TeleportResumeWrapper` (`AMo`,
`314311`) wraps the picker + resume hook (`MBl`), firing `tengu_teleport_started`/`_cancelled`/`_resume_session`.

## Auto-stash / precondition gate — `aBp` + `q4n`

Before resume (and before cloud-create), `aBp(renderer, errorsToIgnore)` probes preconditions (`tgo()`):
`needsLogin`, `needsGitStash` (dirty tree). Unmet ones render `q4n`:
- **`needsGitStash`** → dialog *"Working directory has changes … Teleport will switch git branches …
  Would you like to stash these changes and continue?"*; confirm runs the git stash labelled *"Teleport
  auto-stash"*. (Cloud-create passes `errorsToIgnore = {needsGitStash}` — it doesn't switch branches, so
  it skips this.)
- **`needsLogin`** → *"Teleport requires a Claude.ai account."* login dialog (`forceLoginMethod:"claudeai"`).
Analytics `tengu_teleport_errors_detected` / `tengu_teleport_errors_resolved`.

## Post-resume state — `isTeleported` first-message logging

`setTeleportedSessionInfo({sessionId})` (`oAt`, `2548`) latches
`teleportedSessionInfo = {isTeleported:true, hasLoggedFirstMessage:false, sessionId}`. The **only**
runtime effect: on the first API round-trip after resume, exactly one analytic fires —
`tengu_teleport_first_message_success` (`272499`) or `tengu_teleport_first_message_error {error_type}`
(`272414`) — then `markFirstTeleportMessageLogged` (`jZt`) latches it off. No other behavior is gated on
`isTeleported`.
