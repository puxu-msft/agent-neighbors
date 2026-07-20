#!/usr/bin/env bash
# probe-gate.sh — empirical reverse of the RC local eligibility gate.
#
# Crafts a FORGED claudeAiOauth in an isolated config-dir (no real subscription, no crypto — the
# reader `gs` returns the stored object verbatim, proven in 2.1.205 module 02226-Eo.js), then runs
# the REAL claude 2.1.214 `remote-control` against our MITM recorder inside the isolated netns.
#
# Read the outcome:
#   - wire.jsonl EMPTY + error  → a LOCAL gate check failed; the error string says which → adjust claims.
#   - wire.jsonl has hits        → local gate PASSED; remaining gates are server-side → shape recorder replies.
#
# Params via env (so we can sweep): SUB (subscriptionType), SCOPES (JSON array), EXTRA (extra json fields).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUB="${SUB:-max}"
SCOPES="${SCOPES:-[\"user:inference\",\"user:profile\",\"org:create_api_key\"]}"
ISO="$HERE/probe-config"; rm -rf "$ISO"; mkdir -p "$ISO"
# Forged credential — plausible shape, far-future expiry, dummy tokens.
cat > "$ISO/.credentials.json" <<JSON
{ "claudeAiOauth": {
    "accessToken": "dummy-oauth-access-token-poc",
    "refreshToken": "dummy-refresh",
    "expiresAt": 4102444800000,
    "scopes": $SCOPES,
    "subscriptionType": "$SUB"
} }
JSON
chmod 600 "$ISO/.credentials.json"
# .claude.json (bt()) holds oauthAccount — the RC gate reads SPs()=bt().oauthAccount.organizationUuid.
# Path resolves to $CLAUDE_CONFIG_DIR/.claude.json (join(u??homedir(),".claude.json"), u=CLAUDE_CONFIG_DIR).
cat > "$ISO/.claude.json" <<JSON
{ "oauthAccount": {
    "organizationUuid": "00000000-0000-4000-8000-000000000001",
    "accountUuid": "00000000-0000-4000-8000-000000000002",
    "emailAddress": "poc@example.com",
    "organizationRole": "admin",
    "workspaceRole": null,
    "organizationName": "PoC Org"
  },
  "projects": {
    "$HERE": { "hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true, "projectOnboardingSeenCount": 1 }
  },
  "hasCompletedOnboarding": true
}
JSON


FH=$(mktemp); printf '127.0.0.1\tlocalhost\n127.0.0.1\tapi.anthropic.com\n' > "$FH"
echo "[probe] SUB=$SUB SCOPES=$SCOPES  config=$ISO"
timeout 45 unshare -rmn --map-root-user bash -c '
  ip link set lo up
  mount --bind '"$FH"' /etc/hosts
  export REC_WIRE="'"$HERE"'/wire.jsonl"; : > "$REC_WIRE"
  bun "'"$HERE"'/recorder.mjs" >"'"$HERE"'/recorder.log" 2>&1 &
  REC=$!
  for i in $(seq 1 50); do bash -c "exec 3<>/dev/tcp/127.0.0.1/443" 2>/dev/null && { exec 3>&- 3<&-; break; }; sleep 0.1; done
  # Clean auth env so gs() takes the claudeAiOauth file path (not api-key mode) and targets api.anthropic.com.
  unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
  unset CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_TELEMETRY DISABLE_GROWTHBOOK CLAUDE_CODE_OAUTH_TOKEN
  export NODE_EXTRA_CA_CERTS="'"$HERE"'/certs/cert.pem"
  export CLAUDE_CONFIG_DIR="'"$ISO"'"
  echo "--- claude remote-control (forged claudeAiOauth) ---"
  cd "'"$HERE"'"
  printf "y\n" | timeout 30 claude remote-control 2>&1 | head -30
  echo "--- end ---"
  kill $REC 2>/dev/null; wait $REC 2>/dev/null
' 2>&1 || echo "(outer exit=$?)"
rm -f "$FH"
echo "=== wire.jsonl (requests reaching recorder): $(wc -l < "$HERE/wire.jsonl" 2>/dev/null || echo 0) lines ==="
cat "$HERE/wire.jsonl" 2>/dev/null | head -40
