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
- **B-hardening (2026-07-06, review P3/P6 items independent of the §5 driver-face PoC):**
  - **P3 + per-turn watchdog — stale-handle safety.** The manager runs an `unref()`'d interval (`CODEX_WATCHDOG_INTERVAL_MS`, skipped while `connectionDead`) driving a per-handle 4-tier policy: open gate + unattended → reject the held gates (safe-default decline, independent of `activeTurnId`) + interrupt; running + unattended + **long** turn → interrupt (runaway/wedged upper bound); running + unattended + short → notice only (a healthy turn self-completes — don't discard billed work); running + **attended** + long → a `turn-stalled` heads-up only. **Liveness = any tool interaction** (poll/send/answer/interrupt), not just poll, so a steer-only active driver isn't mis-reaped. The interrupt is bounded (2s race, so a dead transport can't hang it) and only debounces on success — a failed interrupt retries next tick, never disarming the watchdog. `turn-stalled` is judged solely by `turnStartedAt` (never `isRunning`, which is set eagerly and would mis-fire). `STALE_HANDLE_MS` / `TURN_STALLED_MS` are `userConfig`; interval stays internal. (review P3/P6)
  - **P6 — auth precheck TTL + codex-not-on-PATH error.** `makeAuthCheck` caches a *successful* `codex login status` for a short TTL (`CODEX_AUTH_TTL_MS`, default 60s) so a reconnect doesn't re-`spawnSync`; a failure is never cached (so `codex login` then retry takes effect at once). ENOENT (codex binary absent) now raises a clear "not found on PATH" error instead of the misleading "not authenticated". (review P6)

## Near-term — from the external review, NOT yet adopted / 近期（来自外部审查、尚未采纳）

- **Context-isolation face — a `codex-driver` subagent (review §5).** Today the 6 tools are direct-driven in the **main** conversation (interactive, user can steer every turn, but codex's raw output/reasoning/gate schema pile into the main context). Add an OPTIONAL driver-agent definition that owns the full `start→poll→(send/answer)→stop` loop inside a subagent and returns only a distilled conclusion — buying **context isolation** for "go do X with codex, come back with the answer" delegations. Interactive direct-drive stays the default; this is additive.
  - **⚠️ Platform premise to verify FIRST (source can't self-certify):** do the main session and a Task-spawned subagent share the **same** session-lived MCP server instance (hence the same `handleId→handle` Map)? If each subagent spawns its own MCP server, cross-dispatch handle continuity breaks and this needs redesign. Verify via the Claude Code harness before building.
  - Couple it with a forced-`codex_stop` closeout contract (see P3) so an aborted driver doesn't leave an unattended handle.
- **Unattended-handle safety (review P3).** ✅ **Shipped** (see B-hardening above): the stale-handle watchdog now bounds an unattended handle — an un-polled open gate or a runaway/wedged unattended turn is auto-reaped, and a `[stale]` / `[turn-stalled]` notice is surfaced. The tool descriptions still carry the "an un-stopped handle = an unwatched billable turn" framing.
- **Token-pressure guidance (review P5).** `autoCompact` is off (the app-server self-compacts); `codex_poll` surfaces `[tokens] total/window`. A future driver-agent prompt should say how to act on token pressure. Not a defect.
- **Small items (review P6 leftovers).** ✅ auth-precheck TTL cache — **shipped** (B-hardening). ✅ per-turn watchdog — **shipped** (folded into the stale-handle watchdog: a turn that never `turn/completed`s now trips `turn-stalled`, and interrupt if also unattended). A clear error when `codex` isn't on `PATH` — **shipped** (ENOENT branch). Still open: optionally reject held gates on app-server death for parity with interrupt/close (currently harmless — the transport is already dead; see Not planned).

## Not planned / out of scope / 不做

- **Windows** — the module's ADR posture (no Windows). `kill(-pid)` group semantics are POSIX-only; on a non-Linux host the sweep's `/proc` verify returns false and group-kill degrades to a direct kill.
- **Server-initiated push into the conversation** — poll is the port's native PULL cadence; a hook-bridged push is a deferred seam (spec §4/§7).
- **Multi-Claude-shared codex** — that's the intercom **peer** face's topology (N sessions, residency-scoped); this face is private per session, task-scoped.
- **`RUNTIME`-not-on-PATH self-check (review P6, reconsidered).** Not doable: the `.mcp.json` command *and* the SessionStart hooks are both `${user_config.RUNTIME} …`, so if `RUNTIME` isn't on `PATH` the very process that would report it never spawns — Claude Code surfaces the transport spawn error. The detectable, actionable case is the *codex* binary (spawned by our running code), which the ENOENT branch now covers.
- **Reject held gates on app-server death (review P6).** Deferred as harmless: the transport is already dead so no reply can be sent; a held gate self-defaults at `GATE_TIMEOUT_MS` or is cleared on the next `codex_start` reset. Pure interrupt/close parity, zero operational payoff.

## Priority (review §6, adjusted) / 优先级

1. Verify the review §5 platform premise (shared MCP-server instance across subagents) → decide the `codex-driver` face.
2. ~~P3 unattended-handle~~ ✅ shipped (stale-handle watchdog).
3. ~~P6 leftovers (auth-precheck TTL, RUNTIME-availability error)~~ ✅ shipped (auth TTL + codex-PATH error; RUNTIME self-check ruled out as undetectable).
4. P5 token-pressure prompt guidance (bundle with the §5 driver agent).
