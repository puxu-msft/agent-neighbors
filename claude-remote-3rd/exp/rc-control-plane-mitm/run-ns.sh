#!/usr/bin/env bash
# run-ns.sh — spawn a fully isolated user+mount+net namespace that redirects api.anthropic.com to a
# local catch-all recorder, WITHOUT touching the host's /etc/hosts or needing real sudo.
#
# Isolation model (why this is safe for a shared box with peer sessions):
#   unshare -rmn --map-root-user  →  we are uid 0 inside a fresh user+mount+NET namespace.
#     - net ns is private: binding :443 and redirecting api.anthropic.com never leaks to the host,
#       so peer Claude sessions (amber-stoat / maroon-puma / …) are completely unaffected.
#     - mount ns lets us bind-mount a fake /etc/hosts over the real one for THIS process tree only.
#   The whole thing evaporates when the process exits. Nothing to clean up on the host.
#
# Modes:
#   ./run-ns.sh transport     # transport-level check: curl-as-api.anthropic.com → recorder (no claude, no auth)
#   ./run-ns.sh claude [args]  # spawn real `claude remote-control` against the MITM (needs the login-gate unblocked)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${1:-transport}"; shift || true
FAKE_HOSTS="$(mktemp)"
# Only api.anthropic.com is redirected; everything else is left to normal resolution (which, in this
# isolated netns with only lo, will simply fail — informative: it shows what else claude reaches for).
printf '127.0.0.1\tlocalhost\n127.0.0.1\tapi.anthropic.com\n::1\tlocalhost\n' > "$FAKE_HOSTS"

export REC_PORT=443
export REC_CERT="$HERE/certs/cert.pem"
export REC_KEY="$HERE/certs/key.pem"
export REC_WIRE="$HERE/wire.jsonl"
: > "$REC_WIRE"

exec unshare -rmn --map-root-user bash -euo pipefail -c '
  HERE="'"$HERE"'"; MODE="'"$MODE"'"; FAKE_HOSTS="'"$FAKE_HOSTS"'"
  ip link set lo up
  mount --bind "$FAKE_HOSTS" /etc/hosts
  echo "[ns] uid=$(id -u); /etc/hosts → api.anthropic.com=127.0.0.1; lo up"

  # start recorder in background — redirect its output to a logfile so it never holds the
  # caller''s stdout pipe open (that was the earlier hang: head/tee waiting on a live writer).
  bun "$HERE/recorder.mjs" >"$HERE/recorder.log" 2>&1 &
  REC_PID=$!
  for i in $(seq 1 50); do
    if bash -c "exec 3<>/dev/tcp/127.0.0.1/443" 2>/dev/null; then exec 3>&- 3<&-; break; fi
    sleep 0.1
  done

  case "$MODE" in
    transport)
      echo "[ns] transport check: curl https://api.anthropic.com/v1/environments/bridge"
      curl -sS --cacert "$HERE/certs/cert.pem" -X POST https://api.anthropic.com/v1/environments/bridge \
           -H "content-type: application/json" -d "{\"probe\":\"transport\"}" -w "\n[curl] http=%{http_code} sslverify-ok\n" || echo "[curl] FAILED"
      ;;
    claude)
      echo "[ns] spawning real claude remote-control against MITM"
      export NODE_EXTRA_CA_CERTS="$HERE/certs/cert.pem"
      export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$HERE/isolated-config}"
      # NOTE: intentionally UNSET the localhost proxy so claude targets api.anthropic.com (→ recorder).
      unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN
      claude remote-control '"$*"' || echo "[claude] exited $?"
      ;;
    *) echo "unknown mode: $MODE"; kill $REC_PID; exit 2;;
  esac

  kill $REC_PID 2>/dev/null || true
  wait $REC_PID 2>/dev/null || true
  echo "[ns] recorder log: $HERE/recorder.log ; wire: $HERE/wire.jsonl"
'
rm -f "$FAKE_HOSTS"
