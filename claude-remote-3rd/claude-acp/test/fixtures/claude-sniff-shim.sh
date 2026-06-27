#!/bin/sh
# Generic proto-sniff shim: stands in for the `claude` binary that the Agent SDK
# spawns (via CLAUDE_CODE_EXECUTABLE). Tees the stream-json wire through
# proto-sniff to <PROTO_SNIFF_JSONL>.{in,out}.jsonl, then execs the real binary
# with the SAME args. All paths come from the environment so one shim serves
# every capture scenario. See capture.ts for how it is wired.
exec node "$PROTO_SNIFF_MJS" --jsonl "$PROTO_SNIFF_JSONL" --quiet -- "$REAL_CLAUDE" "$@"
