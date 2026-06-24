# Managed Agents — third-party server integration surface

> **Handling.** This report is original analysis and is committed to the repo. The **raw data** it is
> built from — the verbatim docs extracted from the proprietary `claude` binary, the binary dumps, and
> the captured stream-json — is **not** committed: it lives local-only in the git-ignored
> `refs/claude-code-2.1.92/` tree (`managed-agents-docs/MA-*.md`, `bundle.js`, `tools/cli-proxy.*`).
> Regenerate it with [`extract-ma-docs.mjs`](extract-ma-docs.mjs) against your own local binary
> extraction (see `refs/claude-code-2.1.92/README.md`). `MA-*.md` references below point into that
> local-only tree.
>
> **Version note (verified).** The `refs/` directory is named `claude-code-2.1.92` after a **stale
> on-disk binary filename** (`~/.local/share/claude/versions/2.1.92` was overwritten in place by an
> update). Its actual content — and the source of every extraction in this report — is Claude Code
> **2.1.175**, confirmed by 193 internal `"2.1.175"` version strings in `bundle.js`, `claude --version`
> = `2.1.175`, and the differing sha256 of `versions/2.1.92` vs `versions/2.1.92.bak`. Read
> `claude-code-2.1.92` as a path label, not a version.

How a **non-Anthropic server** can plug into the Cloud Managed Agents product (beta
`managed-agents-2026-04-01`). Grounded in the doc set Anthropic ships *inside the `claude` binary*
for its own `/claude-api` skill — extracted faithfully to the local-only
`refs/claude-code-2.1.92/managed-agents-docs/MA-*.md` (16 files: endpoint reference, events &
steering, self-hosted sandboxes, webhooks, tools & skills, core, etc.). Those are the source of
truth; this file is the orientation map.

## What Managed Agents is (one paragraph)

A **hosted agent loop**. You define a reusable, versioned **agent** (`agent_…`: model, system prompt,
tools, skills, MCP servers) and an **environment** (`env_…`: the sandbox). Each run is a **session**
(`session_…`). Anthropic runs the agent loop; tools execute in a per-session container. You drive a
session by **sending events** (`user.message`, `user.interrupt`, …) and **receiving events**
(`agent.message`, `agent.tool_use`, `session.status_idle`, …) over SSE / polling / webhooks. Control
plane (agents, environments) is static config; data plane (sessions, events) is per-task. Plain HTTPS
REST under `https://api.anthropic.com/v1/{agents,sessions,environments,…}`; auth is **header-only**:
`x-api-key` + `anthropic-version: 2023-06-01` + `anthropic-beta: managed-agents-2026-04-01`. No SDK
required — see `../managed-agents-docs/MA-curl-raw-http.md`.

## "Third-party server" is four distinct roles — pick the one you mean

| # | Role | Your server is… | Who runs the agent loop / the tools | Connectivity | Auth credential |
|---|------|-----------------|--------------------------------------|--------------|-----------------|
| 1 | **API client / orchestrator** | the *brain that drives sessions* | Anthropic / Anthropic | you dial out (REST + SSE) | `x-api-key` (org key) |
| 2 | **Self-hosted environment worker** | the *sandbox / compute* | Anthropic / **you** | **you long-poll out only** | environment key `sk-ant-oat01-…` |
| 3 | **Custom-tool handler + webhook sink** | the *tool logic / event sink* | Anthropic / Anthropic (+your custom tools) | you dial out; Anthropic POSTs to you (webhooks) | `x-api-key` + `whsec_…` |
| 4 | **Backend impersonator / proxy** | *standing in for `api.anthropic.com`* | you (or you forward) | a Claude SDK/CLI client dials *you* | whatever you choose to honor |

Roles 1–3 are **blessed, documented integration points**. Role 4 is the un-blessed "be the cloud"
direction (mock / record / MITM / gateway) — feasible only because the wire format is plain and
documented; cross-ref `ide-cli-ipc-channels.md` (which first identified `session.status_*` as the
*cloud* channel, not the local CLI).

---

## Role 1 — API client / orchestrator (the default reading)

Your backend holds an org `x-api-key` and drives everything remotely. Anthropic runs both the loop
and the sandbox (`environment.config.type: "cloud"`).

Minimal flow (raw HTTP, `MA-curl-raw-http.md` + `MA-endpoint-reference.md`):
1. `POST /v1/agents` → `agent_…` (model/system/tools live **here**, not on the session; there is no
   inline agent config under this beta).
2. `POST /v1/environments` (`config:{type:"cloud", networking:{type:"unrestricted"|"limited"}}`) → `env_…`.
3. `POST /v1/sessions` `{agent:{type:"agent",id}, environment_id}` → `session_…`.
4. Drive it: `POST /v1/sessions/{id}/events` to send; `GET /v1/sessions/{id}/events/stream` (SSE) to
   receive. **Open the stream before/concurrent with the first send** — the stream has no replay and
   no backfill (`MA-events-steering.md` § Stream-first; `MA-common-client-patterns.md` Patterns 1,5,7).

Idle-break gate, interrupts, message queuing, `stop_reason: requires_action` semantics: all in
`MA-events-steering.md`. Rate limits: 300 RPM creates / 600 RPM other (org-scoped); model inference
still draws your normal ITPM/OTPM. Scheduled/cron firing → **Deployments** (`depl_`/`drun_`).

## Role 2 — Self-hosted environment worker (you *are* the sandbox)

This is the most literal "be a server that backs managed agents." `config.type: "self_hosted"`: the
**agent loop stays on Anthropic**, but `bash` / file ops / code execute **in a container you control**
— filesystem and network egress never leave your infra. Full doc: `MA-self-hosted-sandboxes.md`.

**Key architectural fact: connectivity is outbound-only.** Your worker **long-polls** Anthropic's work
queue; *Anthropic never dials into your network.* So you need **no public ingress and no inbound
server** — it is not a webhook receiver and not an impersonation of `api.anthropic.com`. (Webhook wake
is an optional optimization, Role 3-style, layered on top.)

- Create env `{type:"self_hosted"}` (bare — no networking/packages sub-fields).
- Generate an **environment key** in Console (`sk-ant-oat01-…`) — scoped to *one env's work queue*,
  much narrower than an org `x-api-key`.
- Run a worker: SDK `EnvironmentWorker(...).run()` (always-on) / `.run_one()` (webhook-woken), or
  `ant beta:worker poll` (fixed toolset). Per-session-container orchestration via the mid-level
  `work.poller` (Python) / `WorkPoller` (TS) — yields `work` items carrying `ANTHROPIC_SESSION_ID` /
  `ANTHROPIC_WORK_ID`; `reclaim_older_than_ms` re-leases dead workers' items.
- Control plane (`GET .../work/stats`, `POST .../work/{work_id}/stop`) uses **`x-api-key`, called from
  OUTSIDE the worker host** — putting an org key on the worker would expose it to agent tool calls.
- Helpers exist for **Python, TypeScript, Go only** (not Java/Ruby/PHP/C#); needs `/bin/bash` at that
  exact path (+ TS: `unzip`, `tar`, Node 22+). `memory_store` resources and vault
  `environment_variable` credentials are **not yet supported** on self-hosted; you mount
  `file`/`github_repository` resources yourself.

## Role 3 — Custom-tool handler + webhook sink (tool brain / notification endpoint)

Two sub-modes; both work with a **cloud** environment (no compute hosting needed):

- **Custom tools** (`MA-tools-skills.md`): the agent invokes a tool your app owns → emits
  `agent.custom_tool_use` → session goes **idle** (`requires_action`) → your server replies with a
  `user.custom_tool_result` event (`custom_tool_use_id`, `content`, `is_error`). Your server becomes
  the implementation behind arbitrary named tools the agent can call. Also see `MA-common-client-
  patterns.md` Pattern 9 (keep non-MCP API secrets host-side via a custom tool).
- **Webhooks** (`MA-webhooks.md`): Anthropic POSTs **HMAC-signed, thin** payloads (event type + IDs
  only) to your **HTTPS:443, publicly-resolvable** endpoint on state transitions
  (`session.status_run_started/idled/terminated`, `vault_credential.refresh_failed`, …). You verify
  with `client.beta.webhooks.unwrap()` (secret `whsec_…` from `ANTHROPIC_WEBHOOK_SIGNING_KEY`), then
  **fetch the resource** for real state. Registered in Console only (no API). Dedupe on `event.id`;
  webhook `data.type` is a **separate namespace** from SSE event types. **Direction note:** *third-party
  → you* webhooks that *trigger* a session (e.g. GitHub push → `sessions.create()`) are just your own
  app code — no Anthropic wire format.

## Role 4 — Backend impersonator / proxy (be the cloud the client talks to)

Because the API is plain HTTPS with documented routes and header-only auth, a server can **serve the
`/v1/sessions/*` surface itself**; an Anthropic SDK (or the `ant` CLI) pointed at
`ANTHROPIC_BASE_URL=https://your-host` will talk to it. Uses:

- **Mock / record / replay** sessions in tests without burning real inference.
- **Transparent proxy / gateway / MITM** — observe or rewrite events between a real client and
  `api.anthropic.com` (the `ANTHROPIC_BASE_URL` pass-through is even an explicit env var the
  self-hosted poller forwards to launched containers, `MA-self-hosted-sandboxes.md`).
- **Policy/egress gateway** in front of the real API.

Caveat: this is **un-blessed** — you're not fulfilling a public contract, only emulating the wire
format as faithfully as you bother to. Re-verify event shapes against `MA-events-steering.md` /
`MA-endpoint-reference.md` and the live API before relying on it.

---

## Decision shortcut

- Want to **run/steer agents from your backend**, Anthropic hosts everything → **Role 1**.
- Want tools/code/data to **run on your own infra** (compliance, private data, custom binaries) →
  **Role 2** (outbound poll worker — no public server).
- Want to **add your own tools** to a hosted agent, or **get notified** of state changes → **Role 3**.
- Want your server to **pretend to be / sit in front of** the managed-agents API → **Role 4** (mock/proxy).

## Provenance / caveats

- Extracted from `claude` **2.1.175** embedded `/claude-api` skill docs (`bundle.js` template-literal &
  string vars `Jp9/Tp9/mp9/Fp9/…`); decoder: [`extract-ma-docs.mjs`](extract-ma-docs.mjs) (committed
  here; operates on the local-only `refs/.../bundle.js`). Beta `managed-agents-2026-04-01`. (The `refs/`
  dir name says `2.1.92` — a stale binary filename; the content is 2.1.175. See the Version note at top.)
- These are Anthropic's *own* client-facing docs, so high fidelity — but beta, version-pinned, and
  some referenced pages (`shared/live-sources.md`, Console security checklist) resolve live, not embedded.
- `refs/` is local-only / git-ignored (see top-level `refs/.../README.md`); proprietary Anthropic
  material, do not commit or redistribute.
