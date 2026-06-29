# claude-remote-3rd/managed-agents-api — local Anthropic-compatible Managed Agents backend

Experiment: **run Claude Code agents locally behind a self-hosted, Anthropic-compatible managed-agents
`/v1/sessions` endpoint.** A local server speaks the Cloud Managed Agents wire protocol (beta `managed-agents-2026-04-01`); the agent loop executes locally via a `claude` stream-json subprocess.
The official `@anthropic-ai/sdk` (pointed at the server via `baseURL`) drives it unmodified — verified end-to-end against real `claude`.

## Why

The Managed Agents API (`/v1/agents`, `/v1/sessions`, `/v1/sessions/{id}/events…`) is plain HTTPS with header-only auth. A client (the official SDK, `ant`, or your own orchestrator) drives *sessions* by sending/receiving *events*. Nothing forces the backend to be Anthropic's cloud: point the client's `baseURL` at a local server that speaks the same wire, and the agent loop can execute wherever you want — here, a local `claude` subprocess. Execution and data stay on your machine while reusing the managed-agents client surface. This is **Role 4** ("backend impersonator / self-hosted MA backend") from [`reverse-engineering/managed-agents-third-party-server.md`](reverse-engineering/managed-agents-third-party-server.md).

## Layout

| Path | What |
|---|---|
| `src/` | The local MA-compatible server (TypeScript, Bun) |
| `remote-client/` | Pure-HTTP "remote client" lib (create + events-stream SSE + send) — the claude.ai/code side; drives a session over the public surface |
| `test/` | Unit (translation, store, sse) + E2E (raw-HTTP + official-SDK full-turn) + skippable live tests |
| `docs/` | Design spec + the original implementation plan |
| `reverse-engineering/` | Protocol report + extraction script (raw data stays local-only in `refs/`) |

## Status — works, SDK-validated

- Official `@anthropic-ai/sdk@0.105.0` (`client.beta.{agents,environments,sessions}.* + events.stream/send`)
  drives a full turn against the server.
- Verified end-to-end against **real local `claude`**, both via raw HTTP and via the official SDK
  (`CCM_LIVE=1`).
- Response shapes pinned faithful to the SDK's `.d.ts` declarations. Open items + scope: see the spec §9
  and "Known limitations".

## Run / test

```bash
cd claude-remote-3rd/managed-agents-api
bun install                    # @anthropic-ai/sdk (devDependency, the fidelity oracle)
bun test                       # unit + E2E (fake-claude + official SDK, no cost)
CCM_LIVE=1 bun test test/live.smoke.test.ts   # real claude turns (costs tokens; needs claude on PATH)
bun run start                  # serve on :8787, backed by real `claude`
```

Point an official-SDK / raw-HTTP managed-agents client at `http://localhost:8787` (`baseURL` / `ANTHROPIC_BASE_URL`). Implemented surface: `POST /v1/agents`, `GET /v1/agents/{id}`, `POST /v1/environments`, `GET /v1/environments/{id}`, `POST|GET /v1/sessions[/{id}]`, `POST|GET /v1/sessions/{id}/events`, `GET /v1/sessions/{id}/events/stream`, `POST /v1/sessions/{id}/archive`. Scope + caveats: [`docs/2026-06-24-ma-local-backend-design.md`](docs/2026-06-24-ma-local-backend-design.md).

## Source-of-truth data (local-only)

The authoritative managed-agents docs and the captured real `claude` stream-json live under the git-ignored `refs/claude-code-2.1.175/` tree (proprietary Anthropic material — do not commit). The extracted content is Claude Code **2.1.175** (verified). Small representative captures are copied into `test/fixtures/` as committed test fixtures. See [`reverse-engineering/README.md`](reverse-engineering/README.md) to regenerate.
