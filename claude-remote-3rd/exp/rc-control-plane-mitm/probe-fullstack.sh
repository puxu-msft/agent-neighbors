#!/usr/bin/env bash
# probe-fullstack.sh — real `claude remote-control` driven by the REAL rc-bridge engine (handleRcBridge),
# with a work item pre-queued so the binary claims it and dials the DATA plane. Discovers exactly what
# surface a real rc worker connects to (vs the --sdk-url spawn contract rc-bridge's own orchestrator uses).
#
# Builds on probe-gate.sh: same forged claudeAiOauth/oauthAccount/trust, same ns isolation.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SUB="${SUB:-max}"; SCOPES='["user:inference","user:profile"]'
ISO="$HERE/probe-config"; rm -rf "$ISO" "$HERE/engine-state"; mkdir -p "$ISO"
cat > "$ISO/.credentials.json" <<JSON
{ "claudeAiOauth": { "accessToken": "dummy", "refreshToken": "dummy", "expiresAt": 4102444800000,
    "scopes": $SCOPES, "subscriptionType": "$SUB" } }
JSON
chmod 600 "$ISO/.credentials.json"
cat > "$ISO/.claude.json" <<JSON
{ "oauthAccount": { "organizationUuid": "00000000-0000-4000-8000-000000000001", "accountUuid": "00000000-0000-4000-8000-000000000002", "organizationRole": "admin", "emailAddress": "poc@example.com" },
  "projects": { "$HERE": { "hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true, "projectOnboardingSeenCount": 1 } },
  "hasCompletedOnboarding": true }
JSON

FH=$(mktemp); printf '127.0.0.1\tlocalhost\n127.0.0.1\tapi.anthropic.com\n' > "$FH"
echo "[fullstack] pre-queue a work item, then run real claude rc against the real rc-bridge engine"
timeout 60 unshare -rmn --map-root-user bash -c '
  ip link set lo up
  mount --bind '"$FH"' /etc/hosts
  export REC_WIRE="'"$HERE"'/wire.jsonl"; : > "$REC_WIRE"
  export RC_DATA_DIR="'"$HERE"'/engine-state"
  bun "'"$HERE"'/recorder.mjs" >"'"$HERE"'/recorder.log" 2>&1 &
  REC=$!
  for i in $(seq 1 50); do bash -c "exec 3<>/dev/tcp/127.0.0.1/443" 2>/dev/null && { exec 3>&- 3<&-; break; }; sleep 0.1; done
  # pre-queue a session work item (claimWork is global → held until the binary polls)
  curl -sS --cacert "'"$HERE"'/certs/cert.pem" -X POST https://api.anthropic.com/_queue-work \
       -H "content-type: application/json" -d "{\"session\":\"sess_fs\"}" && echo " ← queued"
  unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
  unset CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_TELEMETRY DISABLE_GROWTHBOOK CLAUDE_CODE_OAUTH_TOKEN
  export NODE_EXTRA_CA_CERTS="'"$HERE"'/certs/cert.pem"
  export CLAUDE_CONFIG_DIR="'"$ISO"'"
  cd "'"$HERE"'"
  echo "--- claude remote-control (work pre-queued) ---"
  printf "y\n" | timeout 45 claude remote-control 2>&1 | head -30
  echo "--- end ---"
  kill $REC 2>/dev/null; wait $REC 2>/dev/null
' 2>&1 | tail -20 || echo "(outer exit=$?)"
rm -f "$FH"
echo "=== wire summary ==="
python3 -c "
import json,collections
c=collections.Counter(); paths=[]
for l in open('$HERE/wire.jsonl'):
  d=json.loads(l); key=d['method']+' '+d['path'].split('?')[0]; c[key]+=1
for k,v in sorted(c.items()): print(f'{v:3d}  {k}')" 2>/dev/null
echo "=== non-control-plane (data-plane / unknown) hits ==="
python3 -c "
import json
for l in open('$HERE/wire.jsonl'):
  d=json.loads(l); p=d['path'].split('?')[0]
  if not (p.startswith('/v1/environments') or p in ('/v1/sessions','/api/event_logging/v2/batch') or p.startswith('/api/eval') or p.startswith('/_')):
    print(d['method'], p)" 2>/dev/null | sort -u
