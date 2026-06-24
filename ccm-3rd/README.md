# ccm-3rd — Claude Code Managed-agents, 3rd-party exploration base

Exploration base for **running Claude Code agents locally behind a self-hosted,
Anthropic-compatible managed-agents `/v1/sessions` endpoint**. Docs, code, and experiments for
treating a local `claude` process as the execution backend of the Cloud Managed Agents wire
protocol (beta `managed-agents-2026-04-01`).

## Why

The Cloud Managed Agents API (`/v1/agents`, `/v1/sessions`, `/v1/sessions/{id}/events…`) is a plain
HTTPS protocol with header-only auth. A client (the official Anthropic SDK, `ant`, or your own
orchestrator) drives *sessions* by sending/receiving *events*. Nothing forces the backend to be
Anthropic's cloud: point the client's `base_url` at a local server that speaks the same wire, and the
agent loop can execute wherever you want — here, a local `claude` subprocess. That keeps execution and
data on your machine while reusing the managed-agents client surface.

This is **Role 4** ("backend impersonator / self-hosted MA backend") from the survey in
`refs/claude-code-2.1.92/findings/managed-agents-third-party-server.md`.

## Layout

| Path | What |
|---|---|
| `docs/` | Design specs + distilled protocol notes |
| `src/`  | The local MA-compatible server (TypeScript, Bun) |
| `test/` | Unit (event translation) + E2E (full-turn) tests |

## Source of truth for the wire protocol

The authoritative managed-agents docs were extracted faithfully from the `claude` binary's embedded
`/claude-api` skill into `refs/claude-code-2.1.92/managed-agents-docs/MA-*.md` (endpoint reference,
events & steering, etc.). Real local `claude` stream-json output is captured in
`refs/claude-code-2.1.92/tools/cli-proxy.out.jsonl` (used as test fixtures). `refs/` is local-only /
git-ignored; this `ccm-3rd/` tree is committed.

## Status

Spec phase — see `docs/2026-06-24-ma-local-backend-design.md`.

## Run / test (PoC)

```bash
cd ccm-3rd
bun test                       # unit + E2E (fake-claude, no cost)
CCM_LIVE=1 bun test test/live.smoke.test.ts   # real claude turn (costs tokens)
bun run start                  # serve on :8787, backed by real `claude`
```

Point an Anthropic-SDK / raw-HTTP managed-agents client at `http://localhost:8787`
(`base_url` / `ANTHROPIC_BASE_URL`). Implemented surface: `POST /v1/agents`, `GET /v1/agents/{id}`,
`POST /v1/environments`, `GET /v1/environments/{id}`, `POST|GET /v1/sessions[/{id}]`,
`POST|GET /v1/sessions/{id}/events`, `GET /v1/sessions/{id}/events/stream`,
`POST /v1/sessions/{id}/archive`. Scope + caveats: `docs/2026-06-24-ma-local-backend-design.md`.
