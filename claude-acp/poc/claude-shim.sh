#!/bin/sh
# Form-B shim: stand in for the claude binary that the Agent SDK spawns (via CLAUDE_CODE_EXECUTABLE).
# Tee the stream-json wire through proto-sniff, then exec the real binary with the SAME args.
exec node /home/xp/src/neighbors/exp/cc-internals/tools/proto-sniff.mjs \
  --jsonl /tmp/acp-poc/under --log /tmp/acp-poc/under.trace \
  -- "$HOME/.local/bin/claude" "$@"
