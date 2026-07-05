# Roadmap — codex-subagent / 路线图 —— codex-subagent

Direction for the `codex-subagent` plugin (codex-broker's 4th face, packaged for the marketplace). **Source of truth is [`claude-remote-3rd/codex-broker`](../../claude-remote-3rd/codex-broker/)** — any behavior change lands there, then `bun scripts/sync-core.mjs` re-vendors and the drift-guard in `test-selfcheck.mjs` enforces vendored ≡ source. Design rationale: [ADR-034](../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md).

`codex-subagent` 插件（codex-broker 第四张面、打包上架）的方向。**源在 [`claude-remote-3rd/codex-broker`](../../claude-remote-3rd/codex-broker/)**——改行为落在那里、`bun scripts/sync-core.mjs` 再生成，`test-selfcheck.mjs` 的 drift-guard 断言 vendored ≡ source。设计见 [ADR-034](../../claude-remote-3rd/docs/decisions/2026-07-04-codex-mcp-face.md)。

## Shipped / 已交付

- **The 4th face.** An MCP server Claude Code spawns per session; `codex_start/send/poll/answer/interrupt/stop` drive a private, task-scoped, mid-flight-steerable codex subagent. Additive vendored copy of codex-broker's MCP face + core; drift-guarded. (ADR-034)
- **Review-hardening (2026-07-06, from an external review vs the official codex plugin):**
  - **P1 — process-group reaping.** Opt-in `detached` spawn + `kill(-pid)` (fallback to direct kill) so a `codex_stop`/teardown reaps the app-server's *grandchildren* (tool shell/exec), not just the app-server. Opt-in, so the broker daemon + MA are unchanged. Verified against the real `codex app-server` (`argv=["codex","app-server"]`).
  - **P2 — orphan sweep.** The manager writes a DATA-guarded `{hostPid,appServerPid}` pidfile; a SessionStart `sweep-orphans` hook reaps app-servers orphaned by a SIGKILL of the MCP host (host-dead + `/proc`-verified codex → group-kill; live host skipped; stale cleaned).
  - **P4 — configurable capacity + pre-overflow warning.** `MAX_HANDLES` / `GATE_TIMEOUT_MS` / `MAX_BUFFERED` as `userConfig`; `codex_poll` emits a `near-cap` heads-up when the undelivered backlog crosses 90% of the cap (before drop-oldest loses output).
  - **P6 — reaper hardening.** Fixed a stale comment; added a `SIGTERM/SIGINT/beforeExit` backstop so a graceful `kill` of the MCP host also reaps the child.

## Near-term — from the external review, NOT yet adopted / 近期（来自外部审查、尚未采纳）

- **Context-isolation face — a `codex-driver` subagent (review §5).** Today the 6 tools are direct-driven in the **main** conversation (interactive, user can steer every turn, but codex's raw output/reasoning/gate schema pile into the main context). Add an OPTIONAL driver-agent definition that owns the full `start→poll→(send/answer)→stop` loop inside a subagent and returns only a distilled conclusion — buying **context isolation** for "go do X with codex, come back with the answer" delegations. Interactive direct-drive stays the default; this is additive.
  - **⚠️ Platform premise to verify FIRST (source can't self-certify):** do the main session and a Task-spawned subagent share the **same** session-lived MCP server instance (hence the same `handleId→handle` Map)? If each subagent spawns its own MCP server, cross-dispatch handle continuity breaks and this needs redesign. Verify via the Claude Code harness before building.
  - Couple it with a forced-`codex_stop` closeout contract (see P3) so an aborted driver doesn't leave an unattended handle.
- **Unattended-handle safety (review P3).** A handle whose driver context disappears keeps an unattended (billable) turn running until the gate self-defaults at `GATE_TIMEOUT_MS`. Doc it in the tool / future-driver-agent prompts ("an un-stopped handle = an unwatched billable turn"); optionally track `lastPolledAt` and auto-`interrupt` / emit a `[stale]` poll notice past a threshold.
- **Token-pressure guidance (review P5).** `autoCompact` is off (the app-server self-compacts); `codex_poll` surfaces `[tokens] total/window`. A future driver-agent prompt should say how to act on token pressure. Not a defect.
- **Small items (review P6 leftovers).** Short-TTL cache for the auth precheck (avoid a `spawnSync` per reconnect); a per-turn watchdog (a turn that never `turn/completed`s leaves `activeTurnId` non-null — the model can `codex_interrupt`, but there's no auto-bound); a clear error when the configured `RUNTIME` isn't on `PATH`; optionally reject held gates on app-server death for parity with interrupt/close (currently harmless — the transport is already dead).

## Not planned / out of scope / 不做

- **Windows** — the module's ADR posture (no Windows). `kill(-pid)` group semantics are POSIX-only; on a non-Linux host the sweep's `/proc` verify returns false and group-kill degrades to a direct kill.
- **Server-initiated push into the conversation** — poll is the port's native PULL cadence; a hook-bridged push is a deferred seam (spec §4/§7).
- **Multi-Claude-shared codex** — that's the intercom **peer** face's topology (N sessions, residency-scoped); this face is private per session, task-scoped.

## Priority (review §6, adjusted) / 优先级

1. Verify the review §5 platform premise (shared MCP-server instance across subagents) → decide the `codex-driver` face.
2. P3 unattended-handle doc + optional `lastPolledAt` (highest operational value once §5 lands, since a driver-agent amplifies the risk).
3. P6 leftovers (auth-precheck TTL, RUNTIME-availability error) as low-cost polish.
4. P5 token-pressure prompt guidance (bundle with the §5 driver agent).
