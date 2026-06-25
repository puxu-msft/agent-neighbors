# 05 — Endpoint, state & analytics catalog

> Build: `claude-code-2.1.191`. Refs into `refs/claude-code-2.1.191/app.pretty.js`. A quick-reference
> companion to reports 01–04.

## Endpoints

Base URL is `ks().BASE_API_URL` (default `api.anthropic.com`). Auth headers via `rE(token)` add
`anthropic-version: 2023-06-01`; the OAuth token comes from `dGn()`/`Vs()?.accessToken`. Many calls also
send `x-organization-uuid` (`t2()`) and optional `X-Trusted-Device-Token` (`x9()`).

| Method · Path | Fn (id) | Purpose | Notes |
|---|---|---|---|
| `POST /v1/sessions` | `teleportToRemote` `w5` | **Create** cloud session | beta `ccr-byoc-2025-07-29` + `x-organization-uuid`; body = `{title, events, session_context, environment_id, tags?}` |
| `GET /v1/code/sessions` | `sGr` (88457) | List sessions (picker) | maps `{id,title,status,repo,created_at,updated_at}` |
| `GET /v1/code/sessions/{id}` | `Qge` (88485) | Session **metadata** | 404 → "Session not found", 401 → "Session expired" |
| `PUT /v1/code/sessions/{id}` | `aGr` (88525) | Update title | `{title}` |
| `GET /v1/code/sessions/{id}/events` | `pollRemoteSessionEvents` `hRe` | **Poll** events (short-poll) | ≤50 pages, `sort_order:asc`, cursor; skips `env_manager_log`/`control_response` |
| `POST /v1/code/sessions/{id}/events` | `sendEventToRemoteSession` `swi` (88505) | Send an event | `{events:[{payload}]}`; `yPt`=user msg, `iGr`=bash_command |
| `GET /v1/code/sessions/{id}/teleport-events` | `G5a` (216710) | **Resume v2** log fetch | cursor pages (`limit:1000`, cap 100), `X-Trusted-Device-Token` |
| `GET /v1/session_ingress/session/{id}` | `j5a` (216704) | Resume **fallback** log fetch | → `ogo` → `{loglines}` |
| `POST /v1/code/sessions/{id}/archive` | `archiveRemoteSession` `C5` | Archive (close) | 200/409 = success |
| `POST /v1/code/sessions/{id}/mark_read` | `markSessionRead` `lGr` (88536) | Mark read | `{event_id?}` |
| `POST /v1/code/sessions/{id}/client/presence` | `reportClientPresence` `_Pt` (88544) | Presence heartbeat | `{client_id, clear}` → `refresh_after_seconds` |
| `POST /v1/code/github/{subscribe\|unsubscribe}-pr` | `R2t` (177861) via `Igo` | Link session ↔ PR | `{session_id, repo, pr_number}`; 2xx/409 ok |
| `GET /v1/environment_providers` | `Bte` (178400) | List environments | first-party; OAuth (not API key); updates `hasRemoteEnvironment` |
| `POST /v1/environment_providers/cloud/create` | `Cct` (178422) | Auto-create default env | kind `anthropic_cloud`; beta `ccr-byoc-2025-07-29` |
| `GET /api/oauth/organizations/{org}/code/repos/{owner}/{name}` | `LGe` (178471) | **GitHub-app preflight** | returns `status.app_installed`; gates github source |
| (file upload) | `UWa` via `Ego` (217859) | Upload git bundle | returns `fileId` → `seed_bundle_file_id` |
| interrupt → `…/events` | `interruptRemoteSession` `cBp` | Send `control_request{interrupt}` | url/body via `G1n` (178568) |

### Interrupt/event URL builder `G1n` (178568)
- legacy: `${base}/v1/sessions/{id}/events` with `{events:n}`;
- v2: `${base}/v1/code/sessions/{encodeURIComponent(id)}/events` with `{events: n.map(s => ({payload: s.uuid ? s : {...s, uuid: randomUUID()}}))}`.

## In-process state

`teleportedSessionInfo` (state field, default `null`, store at `1679`/`2548`):
```js
{ isTeleported: true, hasLoggedFirstMessage: false, sessionId }
```
- `setTeleportedSessionInfo` (`oAt`) — set on **resume only** (not create); call sites `314190` (interactive),
  `417477` (CLI direct).
- `getTeleportedSessionInfo` (`UZt`) — read only in the two first-message analytics paths.
- `markFirstTeleportMessageLogged` (`jZt`) — latch after the first message logs.

Only effect: a one-shot `tengu_teleport_first_message_success`/`_error` on the first post-resume API call.

Related first-run flags (set by `qWa` after a successful create): `hasUsedRemoteSession` (project scope),
`hasRemoteEnvironment` (global scope).

## Git / source detection helpers

| Fn (id) | Role |
|---|---|
| `F$` (33067) | `detectCurrentRepositoryWithHost` → `{host, owner, name}` of `origin` (cached per-cwd; shells out to `git config --get remote.origin.url`) |
| `_se` (33097) | `parseGitRemote` — SCP & URL forms → `{host, owner, name}` |
| `PNe` (33114) | `parseGitHubRepository` → `"owner/name"` (github.com-gated) |
| `_u` / `Ict` | find-git-root / is-in-git-repo |
| `LGe` (178471) | GitHub-app install preflight (first-party API, not GitHub) |
| `hTn` (88502) | extract cloud branch from `session_context.outcomes[].git_info.branches[0]` |

## Beta headers, env vars, gates

- **Beta header**: `ccr-byoc-2025-07-29` (`oGr`, `$fp`) on create/control/PR/env-create calls.
- **Env vars read**: `CLAUDE_CODE_REMOTE` (CCR mode), `CLAUDE_CODE_OAUTH_TOKEN`(+`_FILE_DESCRIPTOR`),
  `CLAUDE_CODE_ORGANIZATION_UUID`, `CCR_FORCE_BUNDLE`, `CCR_ENABLE_BUNDLE`, `CLAUDE_AFTER_LAST_COMPACT`
  (log fetch). (`CLAUDE_CODE_OAUTH_TOKEN` is **stripped** from forwarded env vars in `w5`.)
- **Gate functions**: `jl()` (first-party provider), `Cs("allow_remote_sessions")` (org policy),
  `tengu_remote_backend` (cloud attach/create flag), `To()` (`/teleport` enablement),
  `tengu_ccr_bundle_seed_enabled` (bundle path), `tengu_ultraplan_config.enabled` + `Ude()` (ultraplan).

## Analytics events (`tengu_teleport_*` and neighbors)

**Resume/CLI**: `tengu_teleport_print`, `tengu_teleport_interactive_mode`, `tengu_teleport_started
{source}`, `tengu_teleport_resume_session {mode|source}`, `tengu_teleport_resume_error {error_type}`,
`tengu_teleport_cancelled`, `tengu_teleport_errors_detected`/`_resolved`,
`tengu_teleport_first_message_success`/`_error`.

**Repo/branch errors**: `tengu_teleport_error_git_not_clean`, `…_branch_checkout_failed`,
`…_repo_not_in_git_dir_sessions_api`, `…_repo_mismatch_sessions_api`, `…_session_not_found_404`.

**Source/bundle**: `tengu_teleport_source_decision {reason, path}`, `tengu_teleport_bundle_mode`,
`tengu_ccr_bundle_upload {outcome, size_bytes, scope, has_wip}`, perf counter `teleport_git_bundle_upload`,
`teleport_generate_title`.

**Create/attach (cloud)**: `tengu_remote_create_session`/`_success`/`_error`, `tengu_remote_attach_session`,
`tengu_ccr_session_link {ccr_session_id, source}`.

**Server-error enums** (clamped by `Ago`/`Tgo`): API types `authentication_error`/`api_error`/`rate_limit_error`/…;
teleport reasons `github_repo_access_denied`, `environment_not_found`, `monorepo_source_required`,
`monorepo_env_required`, `model_not_available_for_org`, `org_storage_quota_exceeded`, …

**Ultraplan**: `tengu_ultraplan_plan_ready`, `tengu_ultraplan_failed`, config
`tengu_ultraplan_config`/`tengu_ultraplan_prompt_identifier`/`tengu_ultraplan_timeout_seconds`.

**Log-fetch perf counters**: `api_teleport_events_fetch` (`network_error`/`not_found`/`auth_expired`/
`forbidden`/`bad_status`/`page_cap`), `api_session_logs_fetch`.
