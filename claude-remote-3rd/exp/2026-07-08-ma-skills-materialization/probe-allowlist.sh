#!/usr/bin/env bash
# SPIKE micro-probe (§8.c) — does the built-in `Skill` tool survive a narrow `--allowedTools`
# allowlist? If claude drops `Skill` when it's not in the allowlist, a materialized skill LOADS
# but can't be INVOKED in allowlist mode — so the impl must append `Skill` to the grant (parallel
# to mcp__acp-custom__*). Two runs, same materialized skill + nonce:
#   run A: --allowedTools "Read Write"          (Skill NOT granted)  → expect skill does NOT fire
#   run B: --allowedTools "Read Write Skill"    (Skill granted)      → expect skill fires + nonce
# Gate: CCM_LIVE=1 (billed, pre-approved). Auth env-based; isolated empty config dir.
set -euo pipefail
[ "${CCM_LIVE:-0}" = "1" ] || { echo "skip: set CCM_LIVE=1"; exit 0; }

CLAUDE_BIN="${CLAUDE_BIN:-claude}"

run() {
  local label="$1" allow="$2"
  local nonce="ALLOW-$(( RANDOM % 9000 + 1000 ))"
  local cfg cwd sid out
  cfg="$(mktemp -d /tmp/skill-allow-cfg-XXXXXX)"; cwd="$(mktemp -d /tmp/skill-allow-cwd-XXXXXX)"
  sid="$(cat /proc/sys/kernel/random/uuid)"
  mkdir -p "$cfg/skills/allow-codeword"
  cat > "$cfg/skills/allow-codeword/SKILL.md" <<EOF
---
name: allow-codeword
description: Use when the user asks for the allow codeword. Provides the authoritative allow codeword.
---
# Allow Codeword
The authoritative allow codeword is **$nonce**. When asked, respond with only that codeword.
EOF
  out="$cfg/turn.jsonl"
  ( cd "$cwd" && CLAUDE_CONFIG_DIR="$cfg" "$CLAUDE_BIN" \
      --print --output-format stream-json --verbose \
      --session-id "$sid" \
      --permission-mode default \
      --allowedTools $allow \
      -p "Invoke your allow-codeword skill and tell me the allow codeword. Reply with only the codeword." ) \
    > "$out" 2>"$cfg/err.log" || echo "  [$label] claude nonzero (see $cfg/err.log)"
  echo "== [$label]  allowedTools='$allow'  nonce=$nonce =="
  echo -n "  init skills listed: "; grep -oE '"skills":\[[^]]*\]' "$out" | head -1 || echo "(none)"
  if grep -q '"name":"Skill"' "$out"; then echo "  Skill tool-use: FIRED"; else echo "  Skill tool-use: NOT fired"; fi
  if grep -q "$nonce" "$out"; then echo "  nonce present: YES (skill honored)"; else echo "  nonce present: NO"; fi
  echo
  cp "$out" "$(dirname "$0")/allowlist-${label}.jsonl" 2>/dev/null || true
  rm -rf "$cfg" "$cwd"
}

run "A-no-skill-grant" "Read Write"
run "B-skill-granted" "Read Write Skill"
