# 02 — Push / create: `teleportToRemote` (`w5`)

> Build: `claude-code-2.1.191`. Refs into `refs/claude-code-2.1.191/app.pretty.js`. Full body:
> [`extracts/01-bGt-core-module.js`](../extracts/01-bGt-core-module.js) lines 314–471.

`teleportToRemote` (`w5`, `app.pretty.js:218218`) is the local→cloud push. It takes a local checkout (or
nothing) and creates a cloud code session via `POST /v1/sessions`. The wrapper
`teleportToRemoteWithErrorHandling` (`wgo`) runs the precondition gate first (login; cloud-create ignores
the dirty-tree precondition) and maps failures to `env_create_failed` / `bundle_failed` / `aborted`.

## Inputs (`w5(e9)` option bag)

Notable fields: `initialMessage`, `initialMessageUuid`, `description`, `source` (analytics origin, e.g.
`"ultraplan"`/`"cliArg"`), `signal`, `branchName`, `permissionMode`, `ultraplan`, `environmentVariables`,
`environmentId` (explicit env → BYOC branch), `poolId`/`useDefaultEnvironment`, `sourceUrl`,
`reuseOutcomeBranch`, `model`, `appendSystemPrompt`, `outputSchema`, `tags`, `githubPr`, `allowBundle`,
and the `onCreateFail`/`onBundleFail` callbacks.

## Preflight gates

Identical to the rest of teleport: `Cs("allow_remote_sessions")` (else `onCreateFail(…, "policy_denied")`),
`jl()` first-party (else `"not_first_party"`), `dGn()` OAuth token (else `"no_access_token"`, with a CCR
diagnostic suffix), `t2()` org UUID (else `"no_org_uuid"`). `CLAUDE_CODE_OAUTH_TOKEN` is **deleted** from
the forwarded `environmentVariables` so it never leaks into the cloud env.

## Two creation branches

`w5` has two structurally different paths depending on whether an **explicit `environmentId`** was given.

### Branch A — explicit environment (`e9.environmentId` set)
Used when the caller already knows the target env (e.g. an env picked in the web UI). Builds source as:
`useBundle` → upload bundle, set `seed_bundle_file_id`; else `sourceUrl` → `git_repository`; else detect
GitHub via `F$()`. Then `POST ${BASE_API_URL}/v1/sessions` with headers `rE(token)` +
`anthropic-beta: ccr-byoc-2025-07-29` + `x-organization-uuid`, body containing `session_context.sources`,
`environment_variables`, optional `model`/`append_system_prompt`/`output_schema`, plus `...O2t(environmentId)`
(= `{environment_id}`).

### Branch B — environment selection (the default path)
1. **Env select** (`[teleport] phase: env-select`): `poolId ?? Go()?.remote?.defaultEnvironmentId`. If no
   pool/env, `fetchEnvironments` (`Bte`, `GET /v1/environment_providers`); if the list is empty, **auto-create**
   a default cloud env (`Cct`, `POST /v1/environment_providers/cloud/create`, kind `anthropic_cloud`). Prefers
   the configured default, then any `anthropic_cloud`, then non-`bridge`, then first. A retry pass guards
   against a silent BYOC fall-through into a dead env (*"fail fast instead"*).
2. **Title/branch** (`rBp`): unless `reuseOutcomeBranch` is given, an LLM call (`querySource:
   "teleport_generate_title"`, prompt `nBp`) produces a ≤6-word `title` and a `claude/…` `branch`. Falls
   back to a truncated description + `claude/task` on any failure.
3. **Branch-detect / source decision** (`[teleport] phase: branch-detect`) — see the tree below.
4. **Bundle upload** if chosen (`[teleport] phase: bundle-upload`).
5. **POST** (`[teleport] phase: POST-sent` → `POST-response status=`).

## The source decision tree

This is the crux of "what does the cloud actually clone." Order of precedence in branch B:

1. **Explicit `sourceUrl`** → `{type:"git_repository", url: sourceUrl, revision: branchName}`
   (reason `explicit_source_url`).
2. **Detected GitHub remote** via `F$(cwd)` → `{host, owner, name}`. Whether this is used depends on a
   **preflight**:
   - BYOC / cloud env (`x`) → skip preflight, trust it (`byoc_env_skip_preflight`).
   - `host === "github.com"` → `LGe(owner, name)` GitHub-app install check (`GET
     /api/oauth/organizations/{org}/code/repos/{owner}/{name}` → `status.app_installed`). Pass →
     `github_preflight_ok`; fail → `github_preflight_failed`.
   - GitHub Enterprise host → optimistic (`ghes_optimistic`).
   If used: `source = {type:"git_repository", url:`https://${host}/${owner}/${name}`, revision}` and an
   `outcomes` entry `{type:"git_repository", git_info:{type:"github", repo:"owner/name", branches:[S]}}`
   is attached so the cloud agent knows which branch to push to. `reuseOutcomeBranch` adds
   `allow_unrestricted_git_push: true`.
3. **Git bundle** (`seed_bundle_file_id`) — taken only when `allowBundle`, **not** a BYOC env, the cwd is
   a git repo, and one of `CCR_FORCE_BUNDLE` / `CCR_ENABLE_BUNDLE` / gate `tengu_ccr_bundle_seed_enabled`
   is set. See "Bundle upload" below.
4. **Empty sandbox** — no source at all. A BYOC env that requires a git source but found none fails fast
   (`byoc_no_git_source`); otherwise *"session will have an empty sandbox."*

Decision is recorded as analytics `tengu_teleport_source_decision {reason, path: github|bundle|empty}`.

## Bundle upload — `Ego` (`app.pretty.js:217859`)

Creates a self-contained git bundle of the local repo (including uncommitted WIP) and uploads it as a
file, returning a `fileId` used as `seed_bundle_file_id`:

1. Reject if not a git repo (`empty_repo`) or the repo has no commits (`for-each-ref` empty → `empty_repo`).
2. **Capture WIP**: `git stash create` → store the resulting commit under `refs/seed/stash` (so
   uncommitted changes ride along). A failed stash with a valid HEAD aborts (`stash_failed`).
3. Build the bundle (`ZNp`) with a max size `GWa()` (hard ceiling `QNp = 104857600` = **100 MB**). Scope
   may degrade: full → `squashed` → `head` (analytics `fallback_squashed`/`fallback_head`); over-size →
   `too_large` → user-facing *"Repo is too large to teleport."*
4. Upload (`UWa`) → `fileId`. Temp bundle and `refs/seed/*` are cleaned up in `finally`.
5. Emits `tengu_ccr_bundle_upload {outcome, size_bytes, scope, has_wip}` and `tengu_teleport_bundle_mode`.

## The create payload (`POST /v1/sessions`)

Body shape `M` (branch B):
```js
{
  title: ultraplan ? `ultraplan: ${title}` : title,
  events: zWa({ initialMessage, initialMessageUuid, permissionMode, ultraplan }),  // see below
  session_context: {
    sources: source ? [source] : [],
    ...(seedBundleFileId && { seed_bundle_file_id }),
    outcomes: outcome ? [outcome] : [],
    model: model ?? Ss(),
    ...(reuseOutcomeBranch && { reuse_outcome_branches: true }),
    ...(githubPr && { github_pr }),
    ...(envVars && { environment_variables }),
    ...(appendSystemPrompt && { append_system_prompt }),
    ...(outputSchema && { output_schema }),
  },
  ...O2t(environmentId),           // { environment_id }
  ...(tags && { tags }),
}
```

### The `events` seed — `zWa` (`app.pretty.js:218206`)
Builds the initial event list the cloud session boots with:
- if `permissionMode`: a `control_request {subtype:"set_permission_mode", mode, ultraplan}` (this is how
  plan-mode / ultraplan is requested on the wire — see [`04-ultraplan.md`](04-ultraplan.md));
- in interactive mode: a `control_request {subtype:"apply_flag_settings", settings:{viewMode:"focus"}}`;
- the first `user` message `{type:"user", message:{role:"user", content: initialMessage}}`.

## Response handling

Accepts `200`/`201`; pulls `id` (rejects a malformed no-id response as `malformed_response`). On success
records `tengu_ccr_session_link` and the `hasUsedRemoteSession`/`hasRemoteEnvironment` first-run flags
(`qWa`), returning `{id, title}`. Error handling is elaborate: 401/403/429 and `github_repo_access_denied`
are logged quietly; a special **monorepo** detector rewrites the message when the source requires the
`anthropics/anthropic` monorepo env; server `type`/`reason` are clamped via `Ago`/`Tgo` for analytics
(`create_request_failed {status, serverType, serverReason}`).

## Headless result collection — `awaitRemoteSessionResult` (`Cgo`)

For non-interactive callers (background remote tasks, ultraplan remote execution), `Cgo` polls
`pollRemoteSessionEvents` (`hRe`) every 1 s for up to 30 min, accumulating the last `assistant`/`result`
events and a tool-call count. It completes normally on `archived` status or after 5 consecutive idle empty
polls; it **errors out** on `requires_action` (a permission prompt with no client to answer it) or 10
consecutive metadata-fetch failures; and returns
`{text, structuredOutput, resultSubtype, usage, totalCostUsd, modelUsage, numTurns, toolCalls}`.
