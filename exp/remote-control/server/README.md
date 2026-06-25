# Experimental third-party Remote Control bridge server

A dependency-free Node implementation of **both** Claude Code Remote Control bridge planes (control + data),
reverse-engineered from CLI 2.1.191. See [`../reports/`](../reports/) for the protocol; this directory is the
runnable artifact.

## What it is

`bridge-server.mjs` is a **protocol observatory + driver**:

- **Observatory** — it implements every documented endpoint permissively and **logs the full request/response
  sequence**, so a redirected real `claude` reveals the exact orchestration (incl. the bits we couldn't trace
  statically).
- **Driver** — `/_say` injects a `user` turn onto a session's inbound SSE stream; the worker's outbound
  `assistant`/`result` events are printed.

It is **not** a faithful re-host of Anthropic's service — just the minimum that makes a worker talk.

## Files

| File | What |
|---|---|
| `bridge-server.mjs` | the server (control plane + data plane + `/_*` operator API). No deps; `node ≥ 18`. |
| `drive.mjs` | operator CLI: `state` / `queue-work` / `say`. |
| `test-selfcheck.mjs` | spawns the server and drives the full loop with a **mock worker**. Self-consistency proof. |

## Run

```sh
node bridge-server.mjs                 # listens on http://127.0.0.1:8787  (PORT, RC_VERBOSE=1 to dump bodies)

# in another shell — server mode flow (operator + observe):
node drive.mjs queue-work sess_demo    # queue a session; next /work/poll dispatches it
node drive.mjs say sess_demo "summarize the repo"
node drive.mjs state
```

## Verify (self-consistency)

```sh
node test-selfcheck.mjs    # 11/11 checks: register → poll → decode work secret → worker register → SSE in → events out
```

> ⚠️ **What this proves and doesn't.** The self-check exercises the server against a **mock worker** — it proves the
> server is an internally-consistent implementation of the documented protocol. It does **not** prove a stock `claude`
> binary connects. The independent oracle is a real, *redirected* binary (below). Self-consistent ≠ verified against
> the real wire peer.

## Driving a REAL `claude` against this server

Per [`../reports/05-redirect-feasibility.md`](../reports/05-redirect-feasibility.md), **no env/config lever redirects
the bridge *control plane*** (override accessor stubbed, base pinned to `https://api.anthropic.com`). But that does
**not** mean you can't drive a real worker — you **skip the control plane** and impersonate the **CCR data plane**:

- **Route 0 — third-party CCR (works; proven by `exp/ccr`):** spawn the worker yourself with
  `claude --print --sdk-url wss://<approved-host>/v2/session_ingress/ws/<id>` (`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`),
  DNS-redirect an approved host (`claude.fedstart.com`, **not** `api.anthropic.com`) to `127.0.0.1`, and bypass the
  `jFl`/`gHf` host allowlist with a self-signed cert trusted via `NODE_EXTRA_CA_CERTS`. No patch, no MITM of
  `api.anthropic.com`. `exp/ccr` reached L1+L2 this way. **This `server/`'s data-plane endpoints are the surface a
  worker connects to under this route** (it would need to serve WSS on the approved host; the SSE/POST contract is the
  same).
- **Control-plane impersonation (only for full Remote Control):** binary patch (not a one-liner) or TLS-MITM of
  `api.anthropic.com` (heavier — intercepts auth + inference). Not needed just to drive a worker.

> ⚠️ An earlier version of this section claimed MITM/patch was *required* to drive a real binary. That over-scoped the
> problem — corrected per `exp/ccr`'s empirical result.

## Endpoint coverage (maps to the reports)

Control plane: `POST /v1/environments/bridge` · `GET …/work/poll` · `POST …/work/{id}/{ack,stop,heartbeat}` ·
`POST …/bridge/reconnect` · `POST /v1/sessions` · `GET /v1/sessions/{id}` · `POST …/archive`.
Data plane: `POST …/worker/register` · `GET …/worker/events/stream` (SSE) · `POST …/worker/{events,internal-events}` ·
`POST …/worker/events/delivery` · `PUT …/worker` · `POST …/worker/heartbeat` · `POST /v1/code/sessions/{id}/events`.
Aux: `GET|PATCH /api/claude_code/notification/preferences`. Unknown routes are logged (`UNHANDLED`) so nothing is
silently missed.

## Status

Self-consistency: **PASS (11/11)**. Real-binary connection via this server: **not attempted** — but the same
data-plane surface was driven for real by `exp/ccr` (Route 0 above).
