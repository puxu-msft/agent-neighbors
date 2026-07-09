#!/bin/sh
# Runtime-detection wrapper for Claude Code plugin hooks & MCP servers.
# SHARED + byte-identical across this repo's plugins — keep it plugin-agnostic (no plugin name / tag);
# tests/runsh-sync.test.mjs asserts every plugins/*/scripts/run.sh is identical to this one.
#
# Why: CC does NOT fall back to a userConfig `default` when expanding ${user_config.X} in a hooks.json
# command — unset -> "Plugin option X isn't set" -> the hook silently dies. And unset userConfig options
# aren't exported to env. So never gate a launch on ${user_config.X}; detect the runtime here instead.
# Probe (bun->node) is the source of the default; the two env vars are validated OPTIONAL overrides:
#   CC_PLUGIN_RUNTIME             -- shared override: set once in settings.json env; every plugin honors it
#   CLAUDE_PLUGIN_OPTION_RUNTIME  -- CC-injected userConfig (per-plugin; only non-empty when explicitly set)
# Each candidate is taken ONLY when non-empty AND resolvable on PATH -- one guard rejects the empty
# string, an unexpanded ${...} literal, and typos. Without it an empty override -> exec "" -> crash.
#
# exec is load-bearing: replaces this shell in place, so fd 0/1/2 (MCP stdio + hook stdin), PID (CC
# manages the runtime as its direct child -- no orphan sh, disconnect-kill & stdin-close self-exit still
# work), exit code, env, and argv all pass through. Never replace exec with `&` or a subshell.

for cand in "$CC_PLUGIN_RUNTIME" "$CLAUDE_PLUGIN_OPTION_RUNTIME"; do
  [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && exec "$cand" "$@"
done
command -v bun  >/dev/null 2>&1 && exec bun  "$@"
command -v node >/dev/null 2>&1 && exec node "$@"

# No runtime found: an environment problem, not fixable by retrying -- never block the session.
echo "[cc-plugin] no JS runtime (bun/node) found; hook/server skipped" >&2
exit 0
