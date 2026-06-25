# 05 — Redirect feasibility & gating (the make-or-break for a third-party server)

> Line numbers reference `refs/claude-code-2.1.191/app.pretty.js`. **[C]** certain (proven by accessor bodies),
> **[I]** inferred.

## Headline verdict [C]

**No stock-binary env/config lever redirects the Remote Control bridge to a custom relay.** Every override hook that
*could* point the bridge at `http(s)://localhost:PORT` is **stubbed dead** in 2.1.191, and the one constant the bridge
actually uses (`ks().BASE_API_URL`) is **hardcoded to `https://api.anthropic.com`** with `$ns()` pinned to `"prod"`.
`ANTHROPIC_BASE_URL` does **not** feed it. The bridge-init scheme guard **explicitly allows `localhost`/`127.0.0.1`
over plain http** — i.e. the redirect was *designed* but is currently *disabled by stubbing the override accessor*.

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
| `SESSION_INGRESS_URL` | YES (6 readers) | teleport/CCR session-ingress host | redirects the **teleport/cloud** plane, **not** the RC bridge worker plane |
| work-secret `api_base_url` | YES, **server-supplied** | per-session data-plane base | only the *server* sets it (inbound) — useless to a client-side knob, but **your** server can use it once you are the control plane |
| `$ns()` → `"local"` (`$Xc`, localhost:8000) | **DEAD** | everything to localhost | `$ns()` hardcoded `return "prod"` |

### Proof: the override is stubbed [C]

```js
function Vue() { return; }                              // getBridgeTokenOverride  → undefined
function que() { return; }                              // getBridgeBaseUrlOverride → undefined
function LVt() { return que() ?? ks().BASE_API_URL; }   // getBridgeBaseUrl  (line ~252023)
```

`CLAUDE_BRIDGE_BASE_URL` maps to accessor `_iu` (line 27944) but grepping `_iu` / `process.env.CLAUDE_BRIDGE_BASE_URL`
across the whole bundle returns **only the definition lines — zero consumers.** Same for `_OAUTH_TOKEN`,
`_SESSION_INGRESS_URL`, `FORCE_BRIDGE`, `MOCK_REMOTE_SETTINGS`, `POST_FOR_SESSION_INGRESS_V2`. [C]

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

The **localhost-http carve-out in the guard is the key tell**: a `localhost` base is anticipated and accepted; only
`que()`/`CLAUDE_BRIDGE_BASE_URL` being inert stops you from supplying one.

## The routes to drive a real `claude` against `server/`

> Reality check: the extracted bundle is **not standalone-runnable** — it calls `Bun.*` APIs (`Bun.embeddedFiles`,
> `Bun.spawn`, `Bun.hash`, …) and loads assets from the compiled exe's `$bunfs` embedded filesystem and `.node`
> native modules. You cannot "patch the JS and run it under node/bun". Any patch must edit the **compiled binary**.

### Route A — binary patch (possible, but NOT a one-liner)

The override is a real stub in the binary:

```js
}function que(){return}                                  // getBridgeBaseUrlOverride — 22 bytes, returns undefined
}function LVt(){return que()??ks().BASE_API_URL}         // getBridgeBaseUrl
```

To make `LVt()` return `http://127.0.0.1:PORT` you must either (a) fit the change in the **same byte length**
in-place — and there is **no room** (`function que(){return}` cannot grow to `…return"http://127.0.0.1:8787"`
without expanding), or (b) grow the bundle and then **rewrite Bun's single-file trailer offsets** (the compiled exe
records the embedded blob's offset/length at the end of the file; growing the middle shifts everything). (b) is doable
but is real binary surgery, not a sed one-liner — out of scope for this experiment. There is **no same-length edit at
`que`/`LVt`** that injects a localhost URL. (So the "localhost-http carve-out in the guard" is a tantalizing tell, but
not reachable by a trivial patch in a stock build.)

### Route B — TLS-MITM of `api.anthropic.com` (no patch; the realistic real-binary route)

`hosts` entry `api.anthropic.com → 127.0.0.1`, a CA the binary trusts, and the bridge server behind a TLS terminator.
This captures **both** planes (the server then steers the data plane to itself via the work-secret `api_base_url`).
Caveats, all real: it also intercepts **auth and inference** to `api.anthropic.com`, so you must already hold valid
cached claude.ai OAuth tokens (the local eligibility gate still runs and calls the feature-flag service — which you'd
also be intercepting); and you must accept/replay the `Authorization`, `anthropic-beta`, and `X-Trusted-Device-Token`
headers. Whether Bun honors `NODE_EXTRA_CA_CERTS` for this is **untested here**. `server/` ships a documented TLS-front
helper for this route, marked UNTESTED.

### What IS demonstrated now

`server/` is a faithful, runnable implementation of both planes, **proven against a mock worker by
`server/test-selfcheck.mjs`** (the full register → poll → SSE-in → events-out loop). That is a **self-consistency**
proof of the server, *not* proof that a stock binary connects — the independent oracle is a real `claude` via Route A
or B, which has not been run end-to-end here. Stated plainly so the result isn't overread.

## Gating chain (must pass before any session) [C]

`getBridgeDisabledReason` (`ter`, line 348994), in order: firstParty provider (`jl`) · not-a-cloud-session (`$j`) ·
managed `disableRemoteControl` (`LYt`) · claude.ai subscription (`Bnr`) · subscriber (`eSt`) · full-scope token
(`Fnr` — rejects `setup-token`/`CLAUDE_CODE_OAUTH_TOKEN`) · org uuid known · org policy `allow_remote_control` (`mzt`)
· feature-flag service reachable (`N4`) · GrowthBook rollout `tengu_ccr_bridge` (`cB`). Plus workspace-trust and
base-URL-scheme guards at init. A third-party-server experiment that patches the base URL still needs a **valid
claude.ai OAuth login** (the gate checks subscription/scope, and the bearer is sent to *your* server — which you can
accept blindly, but the *local gate* must still pass). [C]

## Mock / test env vars (mostly dead) [C]

- `CLAUDE_CODE_MOCK_REMOTE_SETTINGS`, `CLAUDE_CODE_REMOTE_SETTINGS_PATH`, `_POLL_MS`, `_RAW_EVENTS_FILE`,
  `CLAUDE_CODE_REMOTE_HERMETIC_MODE` — **schema-registered, no readers** (scaffolding for a removed/disabled harness).
- `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE`, `CLAUDE_CODE_REMOTE` — **live**, but
  **worker-side** signals (set by the server when spawning a *cloud* worker), not client-side redirect knobs.
- `CLAUDE_BRIDGE_REATTACH_SESSION/SEQ/OUTBOUND_ONLY` — **live**; control reconnect-to-existing-session, not the base URL.

## Open questions

- `$ns()` is pinned to `"prod"` in *this* build; whether a differently-flagged internal build returns non-prod
  (re-enabling the localhost tier) is unverified — would need another binary.
- Whether a TLS-intercepting relay can satisfy `worker/register` + `X-Trusted-Device-Token` fully end-to-end is
  untested (static analysis only).
- No settings.json / managed-settings field for the bridge base URL was found — **[I]** none exists.
