#!/usr/bin/env bash
# Runtime-detection wrapper for Claude Code plugin hooks & MCP servers.
# Copy into your plugin's scripts/, then point hooks.json / .mcp.json commands at it:
#   hooks.json:  "command": "bash \"${CLAUDE_PLUGIN_ROOT}/scripts/run-js.sh\" \"${CLAUDE_PLUGIN_ROOT}/scripts/on-x.mjs\""
#   .mcp.json:   "command": "bash", "args": ["${CLAUDE_PLUGIN_ROOT}/scripts/run-js.sh", "${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs"]
# Invoked as `bash run-js.sh …`, so it needs NO execute bit; the shebang is advisory (for direct testing).
# Despite the `.sh` name this REQUIRES bash (it uses `shopt`) — never launch it with `sh`.
#
# WHY (see the my-skills:cc-plugin-hook-runtime SKILL): on current CC versions, CC does NOT fall back to a userConfig `default` when expanding ${user_config.X} in a hooks.json command — unset → "Plugin option X isn't set" → hook silently dies. And unset userConfig options aren't exported to env. (Both are undocumented and may change in a future release.)
# So never gate a launch on ${user_config.X}; detect the runtime here instead — that stays correct either way. Probe is the source of the default; the env vars are validated OPTIONAL overrides.
#
# WHY bash + execfail (not POSIX sh): the wrapper must survive a present-but-UNRUNNABLE runtime. `command -v bun` can report a bun that then fails to `exec` — either non-executable (missing +x) OR +x-but-ENOEXEC (corrupt / wrong-arch binary).
# `shopt -s execfail` makes a FAILED exec RETURN instead of killing the shell, so control falls through to the next probe (bun → node). POSIX sh has no execfail and terminates on a failed exec, so it cannot fall through — bash is the strictly-more-capable choice here, not a mere preference.
# NO `set -e`: under errexit a failed exec exits 126 regardless, defeating the fallthrough.
# Edge: a +x *text* file with no shebang named `bun` is NOT skipped — bash's ENOEXEC fallback runs it as a shell script; that's not a real corrupt-binary state. A recovered fallthrough also prints a harmless "Exec format error"/"Success" pair on stderr.
#
# Keep this file plugin-agnostic (no plugin name/tag anywhere) and use the SAME override-env name (CC_PLUGIN_RUNTIME) across all your plugins, so every plugin's copy is byte-identical and a monorepo test can assert no drift (see the SKILL's "Copy, don't reference" — marketplace install copies only the plugin dir, so each plugin needs its own copy; a shared/referenced file won't exist after install).
# Change CLAUDE_PLUGIN_OPTION_RUNTIME if your userConfig key isn't RUNTIME; change bun/node to your interpreters (e.g. python3/python).
set -u
shopt -s execfail

# No entry script given (misconfigured command) — exec-ing a bare runtime would open an interactive REPL that blocks on stdin and hangs the hook/session. Fail safe instead of hanging.
[ "$#" -ge 1 ] || { echo "[cc-plugin] run-js.sh: no entry script given; skipped" >&2; exit 0; }

# Overrides: each candidate is taken ONLY when non-empty AND resolvable on PATH — one guard rejects the empty string, an unexpanded `${...}` literal, and typos.
# The override must be a BARE command name or absolute path (NO arguments): `command -v` resolves the whole value as one name, so "node --flag" fails the guard and falls through to the probe. (`:-` keeps `set -u` happy when unset.)
for cand in "${CC_PLUGIN_RUNTIME:-}" "${CLAUDE_PLUGIN_OPTION_RUNTIME:-}"; do
  [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && exec "$cand" "$@"
done

# Probe = the default's single source of truth (works on bun-only AND node-only machines, zero config). execfail makes a failed `exec bun` (an unrunnable bun) fall through to node instead of dying.
command -v bun  >/dev/null 2>&1 && exec bun  "$@"
command -v node >/dev/null 2>&1 && exec node "$@"

# No runtime found: an environment problem, not fixable by retrying — never block the session.
echo "[cc-plugin] no JS runtime (bun/node) found; hook/server skipped" >&2
exit 0

# exec is load-bearing: it replaces this shell in place, so fd 0/1/2 (MCP stdio), PID (CC manages the runtime as its direct child — no orphan shell; CC can still kill the runtime when the client disconnects, and the runtime still self-exits when its stdin closes; an interposed shell breaks both), exit code (e.g. a PreToolUse guard's `exit 2` = block), env, and argv all pass straight through.
# Never replace exec with `&` or a subshell.
