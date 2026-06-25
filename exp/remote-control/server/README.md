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
a stock 2.1.191 binary** — the override accessor is stubbed and the base URL is pinned to `https://api.anthropic.com`.
So:

- **TLS-MITM of `api.anthropic.com`** (the realistic no-patch route): add `127.0.0.1 api.anthropic.com` to `hosts`,
  put this server behind a TLS terminator with a cert the binary trusts, and let the server steer the data plane to
  itself via the work-secret `api_base_url`. Caveats: it also intercepts **auth + inference** (you need valid cached
  claude.ai OAuth, and the eligibility gate's feature-flag calls hit your interceptor too); whether Bun honors
  `NODE_EXTRA_CA_CERTS` is **untested here**. This route has **not been run end-to-end** — it is the documented next
  step, not a verified result.
- **Binary patch** — possible but not a one-liner (the bundle isn't standalone-runnable, and the `function que(){return}`
  stub has no room for a same-length in-place edit; growing it means rewriting Bun's single-file trailer offsets).
  Out of scope.

## Endpoint coverage (maps to the reports)

Control plane: `POST /v1/environments/bridge` · `GET …/work/poll` · `POST …/work/{id}/{ack,stop,heartbeat}` ·
`POST …/bridge/reconnect` · `POST /v1/sessions` · `GET /v1/sessions/{id}` · `POST …/archive`.
Data plane: `POST …/worker/register` · `GET …/worker/events/stream` (SSE) · `POST …/worker/{events,internal-events}` ·
`POST …/worker/events/delivery` · `PUT …/worker` · `POST …/worker/heartbeat` · `POST /v1/code/sessions/{id}/events`.
Aux: `GET|PATCH /api/claude_code/notification/preferences`. Unknown routes are logged (`UNHANDLED`) so nothing is
silently missed.

## Status

Self-consistency: **PASS (11/11)**. Real-binary connection: **not attempted** (requires MITM/patch above).
