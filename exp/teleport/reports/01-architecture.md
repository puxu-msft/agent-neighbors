# 01 — Architecture: the Teleport mechanism

> Build: `claude-code-2.1.191`. All `file:line` refs are into `refs/claude-code-2.1.191/app.pretty.js`.

## What Teleport is

**Teleport** is the first-party `claude` CLI's facility for moving a *code session* between the local
terminal and an Anthropic-hosted **cloud environment**, in both directions, plus a thin derivative
(**ultraplan**) that teleports a *plan* from the cloud back into the local terminal.

It rides the same **agents / environments / sessions / events** engine that the sibling exps impersonate
from the server side. Where `claude-remote-3rd/control` makes the local CLI a **worker** (cloud drives local),
Teleport makes the local CLI an **orchestrator**: it *creates* cloud sessions (pushes the local checkout
up) and *resumes* them (pulls the cloud branch + history back down).

```
                       POST /v1/sessions  (create, beta ccr-byoc-2025-07-29)
   local checkout  ───────────────────────────────────────────────►  cloud code session
   (git source or                                                     runs in an "environment"
    seed bundle)                                                      creates branch claude/…,
                                                                      streams assistant/tool events
   local terminal  ◄───────────────────────────────────────────────
                       GET /v1/code/sessions/{id}/teleport-events     (resume: fetch logs)
                       + git fetch/checkout of the cloud branch
                       + replay history as local messages
```

## The core module `bGt` (`app.pretty.js:217904`)

Everything teleport-side is exported from one module (`ft(bGt, {...})`). Minified-id → public-name map and
one-line role (full bodies in [`extracts/01-bGt-core-module.js`](../extracts/01-bGt-core-module.js)):

| Export | id | Role |
|---|---|---|
| `teleportToRemote` | `w5` | **Push/create**: build source + payload, `POST /v1/sessions`. The big one (217905+, ~160 lines). |
| `teleportToRemoteWithErrorHandling` | `wgo` | wrapper: run precondition gate (`aBp`) then `w5`, normalize failReason. Used by `--cloud`. |
| `teleportResumeCodeSession` | `kWe` | **Resume entry**: gate checks + `validateSessionRepository` + `teleportFromSessionsAPI`. |
| `teleportFromSessionsAPI` | `KWa` | fetch session logs (v2 then ingress fallback) + extract branch. |
| `processMessagesForTeleportResume` | `yGt` | build local message list: history + continuation banner + branch result. |
| `checkOutTeleportedSessionBranch` | `_Gt` | `git fetch` + `checkout` + set-upstream of the cloud branch. |
| `validateSessionRepository` | `uGn` | compare local repo vs session's `git_repository` source → match/mismatch/not_in_repo/no_repo_required. |
| `validateGitState` | `vgo` | refuse if working tree dirty (`tengu_teleport_error_git_not_clean`). |
| `pollRemoteSessionEvents` | `hRe` | `GET /v1/code/sessions/{id}/events` short-poll (≤50 pages), returns new events + branch + status. |
| `awaitRemoteSessionResult` | `Cgo` | headless poll loop (≤30 min) until archived/idle; aggregates text/usage/cost. |
| `archiveRemoteSession` | `C5` | `POST /v1/code/sessions/{id}/archive`. |
| `interruptRemoteSession` | `cBp` | send `control_request {subtype:interrupt}` to a running cloud session. |
| `subscribeRemoteSessionToPR` | `Igo` | `POST /v1/code/github/subscribe-pr` (link session ↔ PR). |
| `toServerErrorType` / `toServerErrorReason` | `Ago` / `Tgo` | clamp server error `type`/`reason` to a known analytics enum. |

Supporting helpers live in adjacent modules: bundle upload `Ego` (217859), session metadata `Qge`
(88485), branch extractor `hTn` (88502), the two log-fetch paths `G5a`/`j5a` (216710/216704), the events
builder `zWa` (218206), title/branch LLM call `rBp`.

## Three flows

### 1. Push / create — `teleportToRemote` (`w5`)
Local → cloud. Detailed in [`02-push-and-create.md`](02-push-and-create.md). Decides a **source**
(explicit URL → detected GitHub `git_repository` → uploaded git **bundle** → empty sandbox), selects or
auto-creates an **environment**, generates a `title` + `claude/…` branch via an LLM call, and
`POST /v1/sessions` with the initial user message wrapped as `events`. Entry points: `--cloud
<description>`, the web app, and ultraplan.

### 2. Resume — `teleportResumeCodeSession` (`kWe`) / `teleportFromSessionsAPI` (`KWa`)
Cloud → local. Detailed in [`03-resume-and-replay.md`](03-resume-and-replay.md). Validates the working
tree is clean and the local repo matches the session's source, fetches the full session log (v2
`teleport-events`, falling back to `session_ingress`), extracts the branch the cloud agent created
(`session_context.outcomes[].git_info.branches[0]`), `git fetch`+`checkout`es it, and replays the cloud
conversation as local messages topped with a "continued from another machine" banner. Entry points:
`--teleport [session]` (interactive picker or direct id), `/teleport` (alias `tp`), and `-p --teleport
<id>` (print/non-interactive, requires an explicit id).

### 3. Ultraplan — plan teleported back to local
Detailed in [`04-ultraplan.md`](04-ultraplan.md). `/ultraplan <prompt>` calls `w5` with
`permissionMode:"plan", ultraplan:true`, then long-polls the cloud session's events. When the user (on
the web) chooses to bring the plan home, the cloud session's `ExitPlanMode` is rejected with feedback
containing the sentinel `__ULTRAPLAN_TELEPORT_LOCAL__`; the local poller detects it
(`jwf`/`ingest`, 310849+) and hands the plan to a local "implement here / new session / cancel" dialog.

## Gating, auth, and provider constraints

Every teleport call is fenced by the same checks (see `w5`/`kWe` heads):

- **First-party only** — `jl()` must be true; otherwise *"Cloud sessions are only available on the
  first-party Anthropic API provider."*
- **Org policy** — `Cs("allow_remote_sessions")` must allow it; otherwise *"Cloud sessions are disabled
  by your organization's policy."*
- **Claude.ai OAuth auth** — token comes from `dGn()` (= `Vs()?.accessToken`, or in CCR mode
  `CLAUDE_CODE_OAUTH_TOKEN`); a bare **API key is explicitly insufficient** (`kWe` error: *"API key
  authentication is not sufficient. Please run /login"*). An **org UUID** (`t2()`) is also required.
- **Feature flags** — cloud attach/create are gated on `tengu_remote_backend`; the `/teleport` slash
  command on `To() && allow_remote_sessions`.

The data-plane base URL is `ks().BASE_API_URL` (defaults to `api.anthropic.com`), and the beta header on
create/control calls is **`ccr-byoc-2025-07-29`** (`oGr`) — the same beta `claude-remote-3rd/ingress` drives. Headers are
built by `rE(token)` (adds `anthropic-version: 2023-06-01`), often plus `x-organization-uuid` and an
optional `X-Trusted-Device-Token` (`x9()`/`yRe()` trusted-device path).

## Relation to the engine and the sibling exps

Teleport is the **request side** of the same wire the siblings answer from the server side:

- `POST /v1/sessions` (teleport create) is the request that `claude-remote-3rd/sessions` documents as the public
  sessions API and that `claude-remote-3rd/ingress`'s worker ingress / `claude-remote-3rd/control`'s bridge backstop must satisfy.
- The `…/events` polling is the same data plane `claude-remote-3rd/ingress` reverse-engineers — but teleport reads it as an
  **orchestrator/observer** over HTTP short-poll, not as the SSE **worker**.
- Teleport never registers a bridge environment (that's `claude-remote-3rd/control`); it *consumes*
  environments (`GET /v1/environment_providers`, auto-create via `POST
  /v1/environment_providers/cloud/create`).

So the cleanest one-liner: **Remote Control = cloud drives local (CLI is worker); Teleport = local drives
cloud (CLI is orchestrator); both are the same sessions/events engine seen from opposite ends.**
