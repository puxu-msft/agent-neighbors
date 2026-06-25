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
| `orchestrator.mjs` | the poll→spawn glue: registers, polls `/work/poll`, spawns a real `claude` worker per the bridge worker contract. Exports `spawnArgsFor` for testing. |
| `drive.mjs` | operator CLI: `state` / `queue-work` / `say`. |
| `test-selfcheck.mjs` | spawns the server and drives the full data-plane loop with a **mock worker**. Self-consistency proof. |
| `test-orchestrator.mjs` | spawns server + orchestrator + a **stub worker**; asserts the spawn contract (argv/env) is assembled exactly. |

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
node test-selfcheck.mjs      # 11/11: register → poll → decode work secret → worker register → SSE in → events out
node test-orchestrator.mjs   # 11/11: /work/poll spawn fields → orchestrator assembles the exact bridge worker contract
```

> ⚠️ **What this proves and doesn't.** Both tests exercise the server against a **mock/stub worker** — they prove the
> server + glue are internally consistent and assemble the documented contract. They do **not** prove a stock `claude`
> binary connects. The independent oracle is a real worker — the **joint E2E with `exp/ccr`** (next section).

## E2E: 3rd-RC control plane ⨝ 3rd-CCR data plane (Route 0)

The realized path to a **real** worker turn (per [`../reports/05-redirect-feasibility.md`](../reports/05-redirect-feasibility.md)
§Route 0): we **become the orchestrator** rather than redirect the stock `claude remote-control` (which is blocked by
the pinned control-plane base + local eligibility gate). `orchestrator.mjs` registers with our control plane, polls
`/work/poll`, and spawns a real `claude` worker per the bridge worker contract; the worker connects to **`exp/ccr`'s
data-plane ingress** over an approved host + TLS bypass, which drives the turn.

```
node bridge-server.mjs   (control plane, localhost — no host/TLS constraint)        ┐  our half
node orchestrator.mjs    (registers, polls, spawns `claude --print --sdk-url …`)     ┘  (3rd RC)
        │  work item .spawn = { sessionId, sdkUrl, session_ingress_token, workerEpoch }
        ▼  claude worker  (CCR_V2 → SSE /worker/events/stream + POST uplink)
exp/ccr  server.mjs       (data-plane ingress on claude-staging.fedstart.com:8788, self-signed TLS)  ┐  amber-owl's half
exp/ccr  e2e-inject.sh    (waits for sse-open, then POSTs /__inject to drive the turn)               ┘  (3rd CCR)
```

**Joint run (coordinated with `exp/ccr`):**

```sh
# amber-owl's half: data-plane ingress on the approved host
CCR_TLS=1 CCR_PORT=8788 bun exp/ccr/server.mjs
# /etc/hosts (sudo, joint-run time, reverted after):  127.0.0.1  claude-staging.fedstart.com

# our half: point the spawn at ccr's data plane + trust its CA
RC_DATAPLANE_WSS=wss://claude-staging.fedstart.com:8788 node bridge-server.mjs
RC_NODE_EXTRA_CA_CERTS=$PWD/exp/ccr/certs/cert.pem node exp/remote-control/server/orchestrator.mjs
node exp/remote-control/server/drive.mjs queue-work sess_e2e   # → orchestrator spawns the real worker
bash exp/ccr/e2e-inject.sh "say hello"                          # → drives a real turn once the worker connects
```

Expected: `sse-open` + worker `register` (L1) → injected turn → real assistant `result` (L2) = full E2E. Inference is
**not** proxied — the worker uses its own `ANTHROPIC_BASE_URL`/creds (the user-owned model channel; out of scope).

## Maturity ladder

| Rung | Status |
|---|---|
| L0 full two-plane protocol map | ✅ (reports) |
| L1 server implements both planes, self-consistent | ✅ `test-selfcheck.mjs` 11/11 |
| L1.5 orchestrator glue assembles the spawn contract | ✅ `test-orchestrator.mjs` 11/11 |
| L2 real worker driven (data plane E2E) | ✅ proven by `exp/ccr` (and the joint run below wires our control plane to it) |
| L3 full third-party bridge E2E (our control plane → spawn → ccr data plane → real turn) | ✅ **ACHIEVED 2026-06-25** — see below |

**L3 result (joint run, `e2e-joint.sh`):** a real `claude` 2.1.191 worker, **spawned by our control-plane
orchestrator**, connected to `exp/ccr`'s data-plane ingress over the approved-host TLS bypass (`sse-open` +
`worker/register` with **our** minted `Bearer sk-ant-si-fake-…` token = L1), was driven by `e2e-inject.sh` to a
**real inference turn** that returned the requested token:

```
assistant.text: "E2E-OK"
result: { subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.34276, result: "E2E-OK" }
```

Independent oracle (real worker, real turn), not self-consistency. Inference billed the real account (the user-owned
model channel; out of scope). Reproduce with `bash exp/remote-control/server/e2e-joint.sh` (needs the `/etc/hosts`
entry + `exp/ccr` checked out; spawns a real turn → costs tokens).

**Local footprint (un-isolated by design).** The spawned worker is a normal `claude` session: it writes a transcript
to `~/.claude/projects/<worker-cwd-hash>/<worker-uuid>.jsonl` (input/output/attachments/file-history) + a
`.ccr-tip.json` bridge marker. The transcript is keyed by the worker's **own UUID**, not the bridge `--session-id`
(separate namespaces); it lands under the worker's **cwd** hash. It does **not** register as a neighbors peer
(`--print`/bridge skips that hook) and leaves no todos/history/Redis pollution. These are kept as normal runtime
files. To run with **zero** local footprint, isolate the worker like `exp/ccr/l1.sh`: a scratch cwd
(`env -C "$(mktemp -d)"`), a temp `CLAUDE_CONFIG_DIR` (**seed `~/.claude/.credentials.json` into it** or the turn
can't authenticate), and a test `CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE`. (Not applied here by choice.)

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

Self-consistency: **PASS** (`test-selfcheck.mjs` 11/11 + `test-orchestrator.mjs` 11/11).

**Full third-party bridge E2E (L3): ACHIEVED (2026-06-25).** This server's **control plane** (`/work/poll` + the
orchestrator glue) drove a real `claude` worker that connected to `exp/ccr`'s **data plane** and ran a real turn
(`assistant: "E2E-OK"`, `result success $0.34276`). See the *Maturity ladder* and *E2E* sections above. The
integrated stack is proven against a real binary; this server's **own** data-plane endpoints remain
mock/stub-tested (the real worker used `exp/ccr`'s ingress over the approved-host TLS bypass).
