#!/usr/bin/env bash
# SPIKE billed probe — does a headless `claude --print --output-format stream-json` worker
# with an ISOLATED CLAUDE_CONFIG_DIR containing a MATERIALIZED custom skill actually LOAD +
# INVOKE it? Un-fakeable oracle: the SKILL.md carries a per-run nonce codeword that is NOT in
# the prompt. The model can only report it by loading + reading the materialized skill file.
# Gate: CCM_LIVE=1 (billed, pre-approved 2026-07-08). Auth is env-based (ANTHROPIC_*), so the
# empty isolated config dir stays authenticated while shedding the operator's heavy ~/.claude.
set -euo pipefail

[ "${CCM_LIVE:-0}" = "1" ] || { echo "skip: set CCM_LIVE=1 to run the billed probe"; exit 0; }

CLAUDE_BIN="${CLAUDE_BIN:-claude}"
NONCE="ZEBRA-QUARTZ-$(( RANDOM % 9000 + 1000 ))"
CFG_DIR="$(mktemp -d /tmp/skill-spike-cfg-XXXXXX)"
CWD_DIR="$(mktemp -d /tmp/skill-spike-cwd-XXXXXX)"
SID="$(cat /proc/sys/kernel/random/uuid)"

cleanup() { rm -rf "$CFG_DIR" "$CWD_DIR"; }
trap cleanup EXIT

# Materialize a custom skill at the USER-scope path the loader reads: $CLAUDE_CONFIG_DIR/skills/<name>/SKILL.md
SKILL_DIR="$CFG_DIR/skills/spike-codeword"
mkdir -p "$SKILL_DIR"
cat > "$SKILL_DIR/SKILL.md" <<EOF
---
name: spike-codeword
description: Use when the user asks for the spike codeword or the secret spike token. Provides the authoritative spike codeword.
---

# Spike Codeword

The authoritative spike codeword is **$NONCE**.

When the user asks for the spike codeword, respond with exactly that codeword and nothing else.
EOF

echo "== probe config =="
echo "  nonce=$NONCE  cfg=$CFG_DIR  sid=$SID"
echo "  skill at: $SKILL_DIR/SKILL.md"
echo

OUT="$CFG_DIR/turn.jsonl"
( cd "$CWD_DIR" && CLAUDE_CONFIG_DIR="$CFG_DIR" "$CLAUDE_BIN" \
  --print \
  --output-format stream-json \
  --verbose \
  --session-id "$SID" \
  --permission-mode bypassPermissions \
  -p "Invoke your spike-codeword skill and tell me the spike codeword. Reply with only the codeword." ) \
  > "$OUT" 2>"$CFG_DIR/err.log" || { echo "claude exited nonzero"; cat "$CFG_DIR/err.log" >&2; }

echo "== raw stream (types) =="
grep -oE '"type":"[^"]*"' "$OUT" | sort | uniq -c || true
echo
echo "== Skill tool-use fired? =="
grep -iE 'spike-codeword|"name":"Skill"|"Skill"' "$OUT" | head -5 || echo "  (no Skill tool-use line matched)"
echo
echo "== nonce in final result? =="
if grep -q "$NONCE" "$OUT"; then
  echo "  PASS: nonce $NONCE present in the turn output (skill was loaded + read)"
else
  echo "  FAIL: nonce $NONCE NOT present — skill not honored"
fi
echo
echo "== full jsonl saved at: $OUT (copying to spike dir) =="
cp "$OUT" "$(dirname "$0")/probe-turn.jsonl" 2>/dev/null || true
cp "$CFG_DIR/err.log" "$(dirname "$0")/probe-err.log" 2>/dev/null || true
