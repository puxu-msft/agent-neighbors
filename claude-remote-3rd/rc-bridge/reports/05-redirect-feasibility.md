# 05 — Redirect feasibility & gating (the make-or-break for a third-party server)

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** certain (proven by accessor bodies), **[I]** inferred.
>
> **Naming-transition note (Stage 0, 2026-06-27):** this report predates the `ingress` → `ccr-ingress` member rename (ADR-007). Body references to `claude-remote-3rd/ingress` (and `ingress/…` paths) now live under `claude-remote-3rd/ccr-ingress/`. The prose is preserved verbatim as the point-in-time reverse-engineering record; the repo-wide name migration is batched into Stage 5.

## Headline verdict [C]

**No stock-binary env/config lever redirects the Remote Control bridge to a custom relay.** Every override hook that *could* point the bridge at `http(s)://localhost:PORT` is **stubbed dead** in 2.1.191, and the one constant the bridge actually uses (`ks().BASE_API_URL`) is **hardcoded to `https://api.anthropic.com`** with `$ns()` pinned to `"prod"`. `ANTHROPIC_BASE_URL` does **not** feed it. The bridge-init scheme guard **explicitly allows `localhost`/`127.0.0.1` over plain http** — i.e. the redirect was *designed* but is currently *disabled by stubbing the override accessor*.

> ## ⚠️ CORRECTION (empirically falsified by the sibling `claude-remote-3rd/ingress`)
>
> The headline above is narrowly true — *the bridge **control plane** cannot be env-redirected*. But the **conclusion I drew from it was wrong**: I claimed that therefore you must MITM `api.anthropic.com` or patch the binary to drive a real worker. **You don't.** The control plane (environment registration + work-poll) is *skippable* — you impersonate the **CCR data plane** directly: spawn the worker yourself with `claude --print --sdk-url wss://<approved-host>/v2/session_ingress/ws/<id>` (`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`), DNS-redirect an approved host (`claude.fedstart.com`) to localhost, and bypass the `jFl`/`gHf` host allowlist with a trusted self-signed cert. **No patch, no `api.anthropic.com` MITM.** This is exactly what `claude-remote-3rd/ingress` proved (L1 connect + L2 inject-drives-a-real-turn). The single real error was the "Routes" section over-scoping the problem to the whole bridge; the worker is driven by `--sdk-url`, not by any base-URL env var. See `claude-remote-3rd/ingress/findings/` for the empirical contract. *(Note: `claude-remote-3rd/ingress` analyzed 2.1.181; the dead env levers in the table are confirmed for 2.1.191 — the working route uses `--sdk-url`, not those env vars.)*

### Lever table

| Lever | Wired? | Would redirect | Verdict |
|---|---|---|---|
| `CLAUDE_BRIDGE_BASE_URL` | **DEAD** | bridge control plane | in env schema (`_iu`), **zero readers** |
| `CLAUDE_BRIDGE_OAUTH_TOKEN` | **DEAD** | bridge bearer | schema only (`biu`), zero readers |
| `CLAUDE_BRIDGE_SESSION_INGRESS_URL` | **DEAD** | data-plane host | schema only (`Eiu`), zero readers |
| `CLAUDE_CODE_FORCE_BRIDGE` | **DEAD** | bypass eligibility | `Nnr()` hardcoded `return false` |
| `getBridgeBaseUrlOverride()` (`que`) | **STUBBED** | control + data plane | body `return;` ⇒ `undefined` |
| `getBridgeTokenOverride()` (`Vue`) | **STUBBED** | bearer | body `return;` ⇒ `undefined` |
| `ANTHROPIC_BASE_URL` | **NO (bridge)** | inference + teleport upload only | `ks()` never reads it |
| `CLAUDE_CODE_API_BASE_URL` | NO (bridge) | teleport/Files-API only | single reader `OWa`, firstParty-gated |
| `CLAUDE_CODE_CUSTOM_OAUTH_URL` | YES, **allowlisted** | `ks().BASE_API_URL` (→ bridge base) | throws unless URL ∈ `ksn` = 3 anthropic/fedstart hosts; **no localhost** |
| `SESSION_INGRESS_URL` | YES (live readers) | MCP-url validation + remote-session attribution + cloud-session connect URL | **does NOT redirect the worker data-plane ingress** — feeds the session-ingress MCP-URL allowlist (`gyd`/`pGr`, L88793), remote-session attribution (`WHt()==="remote"`, L266651), and the claude.ai/code connect URL (`xb`, from:cli). The worker is driven by `--sdk-url`, not this var. (Confirmed in 2.1.191 + amber-owl's 2.1.181 check.) |
| work-secret `api_base_url` | YES, **server-supplied** | per-session data-plane base | only the *server* sets it (inbound) — useless to a client-side knob, but **your** server can use it once you are the control plane |
| `$ns()` → `"local"` (`$Xc`, localhost:8000) | **DEAD** | everything to localhost | `$ns()` hardcoded `return "prod"` |

### Proof: the override is stubbed [C]

```js
function Vue() { return; }                              // getBridgeTokenOverride  → undefined
function que() { return; }                              // getBridgeBaseUrlOverride → undefined
function LVt() { return que() ?? ks().BASE_API_URL; }   // getBridgeBaseUrl  (line ~252023)
```

`CLAUDE_BRIDGE_BASE_URL` maps to accessor `_iu` (line 27944) but grepping `_iu` / `process.env.CLAUDE_BRIDGE_BASE_URL` across the whole bundle returns **only the definition lines — zero consumers.** Same for `_OAUTH_TOKEN`, `_SESSION_INGRESS_URL`, `FORCE_BRIDGE`, `MOCK_REMOTE_SETTINGS`, `POST_FOR_SESSION_INGRESS_V2`. [C]

### Proof: `BASE_API_URL` is pinned [C]

```js
function $ns() { return "prod"; }            // env tier pinned
function ks() {                              // line ~24158
  let e9 = Mns;                              // prod block: BASE_API_URL:"https://api.anthropic.com"
  let t3 = process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL;
  if (t3) { let r10 = t3.replace(/\/$/,"");
    if (!ksn.includes(r10)) throw Error("CLAUDE_CODE_CUSTOM_OAUTH_URL is not an approved endpoint.");
    e9 = { ...e9, BASE_API_URL: r10 }; }     // only mutation; ANTHROPIC_BASE_URL never referenced
  return e9;
}
// ksn = ["https://beacon.claude-ai.staging.ant.dev","https://claude.fedstart.com","https://claude-staging.fedstart.com"]
```

### Bridge init wires both planes to one value [C]

```js
// line ~328864 (interactive); same shape at ~329023 (server mode)
let N = getBridgeBaseUrl();                  // = que() ?? ks().BASE_API_URL = "https://api.anthropic.com"
if (N.startsWith("http://") && !N.includes("localhost") && !N.includes("127.0.0.1"))
  console.error("Error: Remote Control base URL uses HTTP. Only HTTPS or localhost HTTP is allowed."), process.exit(1);
let O = N;                                    // session-ingress base = same value
e1o({ baseUrl: N, getAccessToken, … });       // control-plane client
de = { …, apiBaseUrl: N, sessionIngressUrl: O };  // data-plane config (until a work secret overrides api_base_url)
```

The **localhost-http carve-out in the guard is the key tell**: a `localhost` base is anticipated and accepted; only `que()`/`CLAUDE_BRIDGE_BASE_URL` being inert stops you from supplying one.

## The routes to drive a real `claude` against a third-party server

> Framing fix: "drive a real worker" does **not** require redirecting the **control plane**. The control plane (environment registration + work-poll) is *skippable*. You only need to impersonate the **CCR data plane** the worker connects to. Routes below are ordered easiest→hardest.

### Route 0 — third-party CCR (skip the control plane) — **WORKS; proven by `claude-remote-3rd/ingress`**

Spawn the worker yourself and point it at your fake ingress:

```
claude --print --sdk-url wss://<approved-host>/v2/session_ingress/ws/<id> \
       --session-id <id> --input-format stream-json --output-format stream-json --replay-user-messages
env: CLAUDE_CODE_ENVIRONMENT_KIND=bridge  CLAUDE_CODE_USE_CCR_V2=1  CLAUDE_CODE_WORKER_EPOCH=<n>
     CLAUDE_CODE_SESSION_ACCESS_TOKEN=<ingress token>
```

The only gate is the `--sdk-url` host allowlist `jFl`/`gHf` = {`api.anthropic.com`, `api-staging.anthropic.com`, `beacon.claude-ai.staging.ant.dev`, `claude.fedstart.com`, `claude-staging.fedstart.com`} (hostname-only, `wss:`/ `https:` only). Bypass it the legitimate local way: DNS-redirect an approved host (use `claude.fedstart.com`, **not** `api.anthropic.com`, to avoid touching real auth/usage) to `127.0.0.1`, serve WSS with a self-signed cert trusted via `NODE_EXTRA_CA_CERTS`, and `--sdk-url wss://claude.fedstart.com:<port>/…` (the guard ignores the port). No patch, no `api.anthropic.com` MITM. `claude-remote-3rd/ingress` reached L1 (connect) + L2 (inject stream-json → drives a real Claude turn) this way. This is the realistic route, and it sidesteps the entire "control-plane base is pinned" problem above.

### Route A / B — impersonate the CONTROL plane too (only for full Remote Control)

You'd only need these to be the *bridge orchestrator* (environment registry + work-poll + the claude.ai/code remote client), not merely to drive a worker:

- **Binary patch** — `getBridgeBaseUrl` (`LVt(){return que()??ks().BASE_API_URL}`) with the override stub `function que(){return}` (22 bytes). No same-length in-place edit fits a localhost URL; growing the bundle means rewriting Bun's single-file trailer offsets. Real surgery, not a one-liner.
- **TLS-MITM of `api.anthropic.com`** — captures the control plane, but also intercepts auth + inference and needs a trusted CA; heavier and riskier than Route 0. Avoid unless you specifically need the control plane.

### What IS demonstrated

- `claude-remote-3rd/ingress`: **a real worker connected and was driven through the CCR data plane** (L1+L2) — the genuine real-binary result, via Route 0.
- This `server/`: a faithful implementation of **both** planes, **self-consistency-proven against a mock worker** (`test-selfcheck.mjs`, register → poll → SSE-in → events-out). It has *not* itself been connected to a stock binary; the data-plane half it implements is the same surface `claude-remote-3rd/ingress` drove for real. Stated plainly so nothing is overread.

## Gating chain (must pass before any session) [C]

> ## ⚠️ CORRECTION (2026-07-20, `exp/rc-control-plane-mitm/`)
>
> The closing sentence below — "still needs a **valid claude.ai OAuth login**" — overstated the barrier. The gate's *local* checks read **forgeable plaintext fields** (`gs()` returns stored `claudeAiOauth` verbatim, no crypto; org uuid from `.claude.json` `oauthAccount`). A **dummy** `claudeAiOauth` (forged `scopes`+`subscriptionType`) + `oauthAccount.organizationUuid` + workspace-trust passes the entire local gate; the lone server check (`tengu_ccr_bridge`) is MITM-answered. So Route B (this section's "impersonate the control plane") is fully viable **without a real login and without a binary patch** — empirically proven against real `claude 2.1.214`. Detail + gate map: [`../../exp/rc-control-plane-mitm/README.md`](../../exp/rc-control-plane-mitm/README.md).

`getBridgeDisabledReason` (`ter`, line 348994), in order: firstParty provider (`jl`) · not-a-cloud-session (`$j`) ·managed `disableRemoteControl` (`LYt`) · claude.ai subscription (`Bnr`) · subscriber (`eSt`) · full-scope token (`Fnr` — rejects `setup-token`/`CLAUDE_CODE_OAUTH_TOKEN`) · org uuid known · org policy `allow_remote_control` (`mzt`)· feature-flag service reachable (`N4`) · GrowthBook rollout `tengu_ccr_bridge` (`cB`). Plus workspace-trust and base-URL-scheme guards at init. A third-party-server experiment that patches the base URL still needs a **valid claude.ai OAuth login** (the gate checks subscription/scope, and the bearer is sent to *your* server — which you can accept blindly, but the *local gate* must still pass). [C]

## Mock / test env vars (mostly dead) [C]

- `CLAUDE_CODE_MOCK_REMOTE_SETTINGS`, `CLAUDE_CODE_REMOTE_SETTINGS_PATH`, `_POLL_MS`, `_RAW_EVENTS_FILE`, `CLAUDE_CODE_REMOTE_HERMETIC_MODE` — **schema-registered, no readers** (scaffolding for a removed/disabled harness).
- `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE`, `CLAUDE_CODE_REMOTE` — **live**, but **worker-side** signals (set by the server when spawning a *cloud* worker), not client-side redirect knobs.
- `CLAUDE_BRIDGE_REATTACH_SESSION/SEQ/OUTBOUND_ONLY` — **live**; control reconnect-to-existing-session, not the base URL.

## Open questions

- `$ns()` is pinned to `"prod"` in *this* build; whether a differently-flagged internal build returns non-prod (re-enabling the localhost tier) is unverified — would need another binary.
- Whether a TLS-intercepting relay can satisfy `worker/register` + `X-Trusted-Device-Token` fully end-to-end is untested (static analysis only).
- No settings.json / managed-settings field for the bridge base URL was found — **[I]** none exists.
