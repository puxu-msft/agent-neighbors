# exp/remote-control — Claude Code "Remote Control" / bridge (reverse-engineering)

Reverse-engineering of how the `claude` binary implements **Remote Control** — the feature that lets you drive a
local Claude Code session from claude.ai/code or the Claude mobile app — and an experimental **third-party bridge
server** that speaks the same wire protocol.

Analyzed build: **Claude Code 2.1.191** (Linux x64, Bun single-file executable). Re-verify against the live build
before relying on exact fields — this is a semi-internal surface with no public-API stability guarantee.

## Scope & division of labor with `exp/ccr` and `exp/managed-agents`

This exp and the siblings [`exp/ccr`](../ccr/) and [`exp/managed-agents`](../managed-agents/) are **three
impersonations of one engine** — Claude Code's `agents`/`environments`/`sessions`/`events` + environment-work-queue
machinery — at different product surfaces/betas. All three are **"Role 4 — backend impersonator"** in
[`exp/managed-agents`'s four-role taxonomy](../managed-agents/reverse-engineering/managed-agents-third-party-server.md).
They are **complementary, not merged**:

| | this `exp/remote-control` | [`exp/ccr`](../ccr/) | [`exp/managed-agents`](../managed-agents/) |
|---|---|---|---|
| Surface | RC **bridge control plane** (register + work-poll) + full bridge map | CCR **worker ingress** (data plane) | public **Managed Agents `/v1/sessions` API** |
| Beta | `environments-2025-11-01` | `ccr-byoc-2025-07-29` | `managed-agents-2026-04-01` |
| Approach | static full-protocol RE + two-plane observatory server | black-box bootstrap — empirically drive a real worker | local backend driven by the **official SDK** (fidelity oracle) + real `claude` |
| Owns | `/v1/environments/bridge` registration + work-poll, two-plane architecture, credential ladder, gating, message catalog | `--sdk-url` worker spawn, SSE-inject → real turn, worker-uplink endpoints, provenance | the `/v1/agents/environments/sessions/events` wire, SDK-validated |

Key relationships: **third-party CCR ⊂ third-party Remote Control** (driving a real worker needs only the CCR data
plane — `exp/ccr` skips the control plane via `--sdk-url`); and **Remote Control's bridge = Managed Agents'
"self-hosted environment worker"** productized (same `/v1/environments/{id}/work/...` queue, shared
`reclaim_older_than_ms` — see [`reports/01-architecture.md`](reports/01-architecture.md) § *Relationship to Managed
Agents*). **Data-plane wire details are authoritative in `exp/ccr/findings/`** and **the public sessions/events
protocol is documented by Anthropic's own `MA-*.md` docs** (in `exp/managed-agents/refs/`) — this exp references both
rather than re-deriving, and owns the RC control-plane layer the others bypass.

**Scope axis (orthogonal to the surface split):** all three exps own the **communication / framework / agent layer**
(relay, ingress, work-queue, sessions/events, worker lifecycle, and the *dummy auth* that no-ops the relay boundary).
The **model/inference channel is separate and user-owned**, pluggable behind this layer — out of scope, not a gap.
See [`reports/02-registration-and-credentials.md`](reports/02-registration-and-credentials.md) § *Third-party / dummy
auth & scope boundary*.

## ⚠️ What is / isn't committed

- **Committed:** the analysis **reports** (`reports/`), the **tools** (`tools/`), and the experimental **server**
  (`server/`) — all original work, with small quoted code excerpts for documentation.
- **NOT committed (gitignored):** the **raw extraction** from Anthropic's proprietary binary lives in the **shared,
  repo-root `refs/claude-code-<version>/`** store (`app.js`, `app.pretty.js`, `strings-n6.txt`) — local-only, reused
  across experiments (`cc-internals`, `remote-control`, …). Regenerate with `node tools/extract-bundle.mjs` (writes to
  `<repo-root>/refs/` by default, regardless of cwd).

## TL;DR — what Remote Control is, architecturally

The local CLI makes **outbound HTTPS only** (no inbound ports). It splits into two planes:

- **Control plane** → `https://api.anthropic.com` (the `anthropic-beta: environments-2025-11-01` API).
  The CLI **registers an "environment"** (`POST /v1/environments/bridge`), then **short-polls** for work
  (`GET /v1/environments/{id}/work/poll`, ~2 s). Each work item carries a base64url **work secret**
  `{version:1, session_ingress_token, api_base_url}` — the server hands the CLI a per-session data-plane token
  **and the data-plane base URL**.
- **Data plane** (per session) → `${work_secret.api_base_url}/v1/code/sessions/{id}/worker/...` (the server can
  point this at `bridge.claudeusercontent.com` or anywhere). **Inbound** = an **SSE GET** stream
  (`…/worker/events/stream`, despite the legacy `repl_ws_*` event names it is *not* a WebSocket on the v2 path).
  **Outbound** = batched **HTTP POSTs** (`…/worker/events`, `…/worker/events/delivery`, `PUT /worker`, `…/heartbeat`).

The wire payloads are the **Agent SDK stream-json control protocol** (`user` / `assistant` / `stream_event` /
`result` / `control_request`+`control_response`) wrapped in an SSE/POST envelope keyed by a monotonic
`sequence_num`. Remote permission prompts are SDK `can_use_tool` control requests surfaced as `worker_status:
"requires_action"`. Mobile push is **server-driven** off that status (the CLI never sends a push directly).

## ⛔ Headline feasibility verdict (for the third-party server)

**No stock-binary env/config lever redirects the bridge to a custom relay.** Every override hook that *could* point
the bridge at `http(s)://localhost:PORT` is **stubbed dead** in 2.1.191:

| Lever | Status |
|---|---|
| `CLAUDE_BRIDGE_BASE_URL` / `_OAUTH_TOKEN` / `_SESSION_INGRESS_URL` | registered in env schema, **zero readers** |
| `getBridgeBaseUrlOverride()` / `getBridgeTokenOverride()` | bodies are `return;` (always `undefined`) |
| `CLAUDE_CODE_FORCE_BRIDGE` | `Nnr()` hardcoded `return false` |
| `ANTHROPIC_BASE_URL` | does **not** feed the bridge base (only inference/teleport) |
| `$ns()` env tier | hardcoded `return "prod"` → base pinned to `https://api.anthropic.com` |
| `CLAUDE_CODE_CUSTOM_OAUTH_URL` | the *only* live lever into `BASE_API_URL`, but allowlisted to 3 anthropic/fedstart hosts (no localhost) |

Notably the bridge-init scheme guard **explicitly allows `localhost`/`127.0.0.1` over plain http** — the redirect
was *designed* but is currently *disabled by stubbing the override accessor*.

> ⚠️ **But "no control-plane redirect" ≠ "can't drive a real worker."** (An earlier conclusion here over-scoped this —
> corrected.) You **skip the control plane** and impersonate the **CCR data plane** directly: spawn the worker with
> `claude --print --sdk-url wss://<approved-host>/v2/session_ingress/ws/<id>` (`CLAUDE_CODE_ENVIRONMENT_KIND=bridge`),
> DNS-redirect an approved host (`claude.fedstart.com`) to localhost, bypass the `jFl`/`gHf` host allowlist with a
> trusted self-signed cert. **No patch, no `api.anthropic.com` MITM.** This is the route the sibling **`exp/ccr`**
> empirically proved (L1 connect + L2 inject-drives-a-real-turn). Patching the binary or MITM-ing `api.anthropic.com`
> are only needed to impersonate the *control plane* (full Remote Control), not to drive a worker. See
> [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md).

What **is** demonstrated: **the full third-party bridge E2E (L3) was achieved (2026-06-25)** — this `server/`'s
control plane + an orchestrator glue spawned a **real** `claude` worker that connected to `exp/ccr`'s data plane and
ran a real turn (`assistant: "E2E-OK"`, `result success $0.34276`). The server faithfully implements **both** planes
and passes self-consistency tests (`test-selfcheck.mjs` + `test-orchestrator.mjs`, 11/11 each); its own data-plane
endpoints remain mock-tested (the real worker used `exp/ccr`'s ingress over the approved-host TLS bypass). See
[`server/README.md`](server/README.md) § *E2E* + *Maturity ladder*.

## Reports

| File | What |
|------|------|
| [`reports/01-architecture.md`](reports/01-architecture.md) | The two-plane model, session lifecycle, invocation modes, teleport-vs-bridge, the full endpoint map. |
| [`reports/02-registration-and-credentials.md`](reports/02-registration-and-credentials.md) | `POST /v1/environments/bridge` request/response, the credential ladder (OAuth → work secret → session_ingress_token → trusted-device attestation), refresh, eligibility gating. |
| [`reports/03-transport.md`](reports/03-transport.md) | The poll loop (intervals/backoff/give-up), the SSE inbound reader + POST outbound writer, reattach/reconnect by sequence number, the three heartbeats. |
| [`reports/04-message-protocol.md`](reports/04-message-protocol.md) | The envelope; full catalog of inbound (`client→CLI`) and outbound (`CLI→client`) `payload.type`s; SDK control mapping; slash-command allowlist; push preferences. |
| [`reports/05-redirect-feasibility.md`](reports/05-redirect-feasibility.md) | The make-or-break: every redirect lever traced with accessor bodies; the patch and MITM routes; mock/test env vars. |
| [`reports/06-extraction-method-and-lessons.md`](reports/06-extraction-method-and-lessons.md) | How the bundle is extracted now (single contiguous run + esbuild beautify) vs the old scatter method; reusable lessons. |

## Tools

| Script | What |
|--------|------|
| [`tools/extract-bundle.mjs`](tools/extract-bundle.mjs) | Canonical extractor: grab the single largest contiguous printable run (= the whole Bun-CJS app), esbuild-beautify it to a line-numbered, re-parseable `app.pretty.js`, dump strings. |

## Reproduce

```sh
# run from the repo root; writes to the shared <repo-root>/refs/claude-code-<ver>/ (gitignored)
node exp/remote-control/tools/extract-bundle.mjs
grep -n 'registerBridgeEnvironment' refs/claude-code-2.1.191/app.pretty.js   # line-numbered, grep-friendly
node --check refs/claude-code-2.1.191/app.pretty.js                          # the beautified bundle re-parses
```

All report line numbers reference `<repo-root>/refs/claude-code-2.1.191/app.pretty.js`.
Then see `server/README.md` to run the experimental bridge server.
