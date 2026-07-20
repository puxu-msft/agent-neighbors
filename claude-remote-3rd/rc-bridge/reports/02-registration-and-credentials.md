# 02 — Registration & credentials

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** certain, **[I]** inferred.
>
> **Naming-transition note (Stage 0, 2026-06-27):** this report predates the `ingress` → `ccr-ingress` member rename (ADR-007). Body references to `claude-remote-3rd/ingress` (and `ingress/…` paths) now live under `claude-remote-3rd/ccr-ingress/`. The prose is preserved verbatim as the point-in-time reverse-engineering record; the repo-wide name migration is batched into Stage 5.

## Disambiguation (read first)

The bundle has **three** "bridge"-named subsystems sharing vocabulary — don't conflate:

- **Remote Control / RC bridge** (this report): registers an *environment* against the **first-party API** `https://api.anthropic.com`. Events `tengu_bridge_*`.
- **Chrome MCP bridge**: a separate WebSocket bridge to the browser extension (`wss://bridge.claudeusercontent.com`, gated by `USE_STAGING_OAUTH`/`LOCAL_BRIDGE`). Not RC.
- **`bridge.claudeusercontent.com`** literal: the **session-ingress host allowlist** (`hyd` Set) + Chrome bridge —the RC **data plane** host (server-supplied via the work secret), **not** the RC control plane.

RC environment registration POSTs to `${getBridgeBaseUrl()}/v1/environments/bridge`, and `getBridgeBaseUrl()` = `https://api.anthropic.com` in stock 2.1.191 (see report 05). [C]

## Registration request — `POST /v1/environments/bridge`

API client factory `e1o` (line ~327644); header builder `o`, registration call `registerBridgeEnvironment` (line 327670):

```js
// headers
{ Authorization: `Bearer ${oauthAccessToken}`,
  "Content-Type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "environments-2025-11-01",          // pMr.header
  "x-environment-runner-version": "2.1.191",            // runnerVersion.VERSION
  "User-Agent": <zh()>,
  "X-Trusted-Device-Token": <token> }                   // only if a trusted-device token is enrolled

// body  (POST ${baseUrl}/v1/environments/bridge, timeout 15000, validateStatus<500)
{ machine_name: os.hostname(),
  directory:    <cwd>,
  branch:       <git branch>,
  git_repo_url: <remote url>,
  max_sessions: <1 for single-session, else --capacity / 32>,
  metadata: { worker_type: "claude_code" },
  ...(reuseEnvironmentId && { environment_id: reuseEnvironmentId }) }   // env reuse, from a 4h "bridge pointer" file
```

`bridgeId` and a client `environmentId` are fresh UUIDs at the call site (line ~328864). **No** public keys, **no** client signature/attestation nonce, **no** spawn-mode field in the body (spawn mode is local config). [C]

### Response

```js
let it = await registerBridgeEnvironment(de);
_e = it.environment_id;      // authoritative server id (replaces client reuse id; mismatch ⇒ pointer cleared)
ye = it.environment_secret;  // opaque credential, threaded into the loop runtime; in the redaction list
```

Only `environment_id` + `environment_secret` are read; the body is **not** zod-validated. No URLs/tokens/expiry come back on the registration response itself — the per-session token + data-plane URL arrive later via the **work secret**. [C]

### Errors (`NEe`)

`401` auth-failed (→ subscription message); `403` access-denied / "session expired" (if `mKt`); `404` "not available for this organization"; `410` `environment_expired`; `429` with `retryAfterMs`. Caller emits `tengu_bridge_registration_failed{status}`. [C]

### Session creation — `POST /v1/sessions` (`hrf`)

After env registration, per session:
```js
body = { title?, events, session_context:{sources,outcomes,model,cwd,reuse_outcome_branches:true},
         environment_id, source:"remote-control", permission_mode?, tags? }   // tags e.g. "remote-control-cli"
headers += { "anthropic-beta":"ccr-byoc-2025-07-29", "x-organization-uuid":<org> }
```
Response `R.id` = session id. `archiveSession` → `POST /v1/sessions/{id}/archive` (409 = already archived). [C]

## The credential ladder

| Credential | Source | Sent as | Lifetime / refresh |
|---|---|---|---|
| **OAuth access token** | `Vs().accessToken` (claude.ai login) | `Authorization: Bearer` on all control-plane calls | OAuth; on 401 → `onAuth401` refresh + 1 retry |
| **`environment_secret`** | registration response | consumed internally by loop runtime (redacted; exact replay site outside traced window) [I] | env lifetime |
| **work secret** | `secret` field of a `/work/poll` item; base64url JSON `{version:1, session_ingress_token, api_base_url, use_code_sessions?}` (decoder `WVl`) | decoded, not sent verbatim | per work item |
| **`session_ingress_token`** | inside the work secret (a `sk-ant-si-…`/JWT) | `Authorization: Bearer` on data-plane (`/worker/...`) + passed to spawned session | short-lived JWT; scheduler refreshes ~5 min before `exp`, emits `tengu_bridge_token_refreshed`; decode failure → `tengu_bridge_work_secret_failed` |
| **Trusted-Device token** (attestation) | `POST ${BASE_API_URL}/api/auth/trusted_devices` `{display_name}` → `{device_token}`; also `CLAUDE_TRUSTED_DEVICE_TOKEN` | `X-Trusted-Device-Token` header (conditional) | opaque; on 403 untrusted_device → re-enroll (5-min backoff) + retry |

Redaction list (`kfp`): `["session_ingress_token","environment_secret","access_token","secret","token"]`. [C]

## Attestation (`tengu_bridge_attestation_enforce`)

Attestation is **token-based, not client-side crypto signing.** Enrollment sends only a display name + OAuth bearer and stores an opaque `device_token`, replayed as `X-Trusted-Device-Token`. The *device attestation status* (`VERIFIED`, `ABSENT`, …) is computed **server-side** and reported back on each inbound event. [C]

What enforcement gates is **inbound event acceptance**, not registration: `getAttestationFilterPolicy` (`DGe`, line ~10283-region) — only if the Statsig gate `tengu_bridge_attestation_enforce` is on **and** org policy `require_trusted_devices` is enforced does it **drop** events whose `DEVICE_ATTESTATION_STATUS_*` isn't in the accept set (default accept: `VERIFIED`, `VERIFIED_KEYLESS_DEVICE`, `VERIFIED_BY_GATE`). Default config is permissive (`enforce:false`). `tengu_bridge_attestation_enforce_config` carries `{accept_level, accept_statuses}`. The Node `crypto` symbols in the bundle are just the stdlib re-export, unrelated. [C]

## Eligibility gating (`getBridgeDisabledReason` = `ter`, line 348994)

> ## ⚠️ CORRECTION (2026-07-20, empirically falsified by `exp/rc-control-plane-mitm/`)
>
> §"Third-party / dummy auth" below (and [report 05](05-redirect-feasibility.md) §gating chain) concluded this gate **needs a real claude.ai login state** and that "a fake control-plane server cannot satisfy this local precondition." **That conclusion is wrong.** Every *local* check here reads **plaintext fields** from `.credentials.json` (`claudeAiOauth`, returned verbatim by `gs()` — no signature/crypto verification) and `.claude.json` (`oauthAccount` via `SPs()=bt().oauthAccount`). A fully **forged** `claudeAiOauth` (`accessToken` any non-empty string; `scopes:["user:inference","user:profile"]`; `subscriptionType:"max"`) + `oauthAccount.organizationUuid` (any uuid) + a trusted-project entry passes the **entire** local gate. The only server-side check is GrowthBook `tengu_ccr_bridge`, which a MITM answers. Empirically proven: real `claude 2.1.214 remote-control` registered + ran a work-poll loop against a local MITM control plane with a forged credential — **no real subscription, no binary patch**. Full gate map + minimal recipe: [`../../exp/rc-control-plane-mitm/README.md`](../../exp/rc-control-plane-mitm/README.md). The 2.1.191 prose below is preserved as the point-in-time record.

Evaluated in order; first failure returns the user-facing string:

```
Nnr()                       → if true, allow (DEAD: returns false)
!jl()                       → "only available when using Claude via api.anthropic.com"   (firstParty provider)
$j()                        → "not available inside a cloud session"
LYt()                       → "disabled by your organization's policy (managed setting `disableRemoteControl`)"
!Bnr()                      → "requires a claude.ai subscription. Run `claude auth login` …"
!eSt()                      → subscriber check
!Fnr()                      → "requires a full-scope login token. Long-lived tokens (setup-token / CLAUDE_CODE_OAUTH_TOKEN) are inference-only …"
!org uuid                   → "Unable to determine your organization …"
mzt() == "unavailable"      → "Couldn't verify your organization's Remote Control policy …"
mzt() == "denied"           → "disabled by your organization's policy" / compliance message
!N4()                       → feature-flag service unreachable / DISABLE_GROWTHBOOK
!cB("tengu_ccr_bridge")     → "not yet enabled for your account …"   (GrowthBook rollout flag)
→ null (eligible)
```

Separate gates at bridge init: **workspace trust** (`if(!_()) "Workspace not trusted…"`, line 328866); **base-URL scheme** (rejects plain http unless localhost/127.0.0.1, line ~328865); **worktree prereq**. `claude doctor`'s `V0o` (line 349041) enumerates the same checks for diagnostics. [C]

## Third-party / "dummy auth" & scope boundary

When a third-party server impersonates the bridge (or CCR ingress, or the MA API), the credentials above are **no-op'd, not forged.** There are **two distinct auth boundaries**, and dummy auth only touches the first:

1. **The impersonated relay/comms boundary** (client → our fake server): the binary sends `Authorization: Bearer
   <OAuth>` + `X-Trusted-Device-Token` (RC control plane), or `Authorization: Bearer <session_ingress_token>` (CCR
   data plane), or `x-api-key` (MA). All of these were always **validated server-side by Anthropic** — so once *we* are the server, we simply **don't validate them**. We don't fabricate a valid Anthropic credential; we replaced the validator. Empirically: `claude-remote-3rd/ingress` connects a real worker with a literal `Bearer poc-token` (no-op'd at the ingress); `claude-remote-3rd/sessions`' server has **no auth check at all** for the SDK's `x-api-key`; this exp's observatory server redacts-and-accepts any bearer/attestation.
2. **The model/inference boundary** (the agent loop → its model channel): **out of our scope.** The agent loop's model channel is a **separable concern owned elsewhere** (the user's own model channel). Our domain is the **communication / framework / agent layer** (relay, ingress, work-queue, sessions/events, worker lifecycle); we do **not** touch the model channel, and dummy auth deliberately does not cover it. The model channel plugs in at a clean seam — e.g. `claude-remote-3rd/ingress`'s capability **G** (control `ANTHROPIC_BASE_URL` ⇒ model I/O routes through you), or `claude-remote-3rd/sessions` backing the loop with a local `claude` subprocess whose model channel is independently configured. A faithful comms/framework layer + a separately-owned model channel = a complete, working stack.

**Two non-auth gates that dummy auth does NOT solve** (handled by other means, not by a fake credential):

- **CCR `--sdk-url` host allowlist (`jFl`/`gHf`) + TLS trust** — a *transport-trust* gate, not auth. Bypassed by approved-host DNS redirect + a self-signed CA trusted via `NODE_EXTRA_CA_CERTS` (`claude-remote-3rd/ingress`). Authoritative detail: `claude-remote-3rd/ingress/findings/01-handshake.md`.
- **RC control-plane local eligibility gate** (`getBridgeDisabledReason`, §gating above) — runs **in the binary before it connects**, requiring a real claude.ai OAuth login + full-scope token + subscription + org policy + GrowthBook `tengu_ccr_bridge` (some calls hit Anthropic's flag service). A fake control-plane server cannot satisfy this local precondition; it needs a real login state — which is why `claude-remote-3rd/ingress` **skips the control plane** (spawns the worker via `--sdk-url`) to avoid the gate entirely. **[⚠️ SUPERSEDED 2026-07-20 — see the CORRECTION banner in §gating: the local checks read forgeable plaintext fields; a dummy `claudeAiOauth` passes the whole gate with no real login and no patch. Proven in `exp/rc-control-plane-mitm/`.]**

> Scope line: **we own the comms/framework/agent layer; the model channel is separate and user-owned, pluggable behind it.** "Real inference still bills the real account" is *by design and out of scope* — not a gap in the third-party implementation.

## Open questions
- Whether the registration response *also* returns ingress/poll URLs the client ignores (no `safeParse`) — unverified.
- `api_base_url` inside the work secret can differ from the control base; precedence beyond the type-check not traced.
