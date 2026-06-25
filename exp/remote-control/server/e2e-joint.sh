#!/usr/bin/env bash
# e2e-joint.sh — the 3rd-RC ⨝ 3rd-CCR joint end-to-end run (L3).
#
# Brings up exp/ccr's data-plane ingress + our control plane + orchestrator, queues a session (→ our
# orchestrator spawns a REAL `claude` worker per the bridge worker contract), waits for the worker to
# connect to the ingress, injects a turn, and dumps the proof (assistant + result) from the wire-log.
#
# Prereqs (one-time): /etc/hosts has `127.0.0.1  claude-staging.fedstart.com`; `bun`, `node`, `claude`
# on PATH; exp/ccr checked out (its server.mjs + e2e-inject.sh + certs/). Spawns a real inference turn
# → costs tokens (the worker uses its own ANTHROPIC_BASE_URL/creds = the user-owned model channel).
#
# Usage: bash e2e-joint.sh ["<prompt>"]    (default prompt asks the worker to reply "E2E-OK")
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"   # repo root from server/ dir
CCR="$ROOT/exp/ccr"
RC="$ROOT/exp/remote-control/server"
CERT="$CCR/certs/cert.pem"
WIRE="$CCR/findings/wire-log.jsonl"
PROMPT="${1:-Reply with exactly the token: E2E-OK}"
LOG="$(mktemp -d)"

command -v bun >/dev/null || { echo "need bun (exp/ccr ingress)"; exit 1; }
getent hosts claude-staging.fedstart.com | grep -q 127.0.0.1 || { echo "missing /etc/hosts: 127.0.0.1 claude-staging.fedstart.com"; exit 1; }

[ -f "$WIRE" ] && mv "$WIRE" "$WIRE.bak.$(date +%s)"   # avoid stale sse-open

CCR_TLS=1 CCR_PORT=8788 bun "$CCR/server.mjs" >"$LOG/ccr.log" 2>&1 &  CCR_PID=$!
RC_DATAPLANE_WSS=wss://claude-staging.fedstart.com:8788 PORT=8787 node "$RC/bridge-server.mjs" >"$LOG/ctrl.log" 2>&1 &  CTRL_PID=$!
RC_CONTROL_BASE=http://127.0.0.1:8787 RC_NODE_EXTRA_CA_CERTS="$CERT" node "$RC/orchestrator.mjs" >"$LOG/orch.log" 2>&1 &  ORCH_PID=$!
cleanup(){ pkill -f 'session-id sess_e2e' 2>/dev/null; kill "$CCR_PID" "$CTRL_PID" "$ORCH_PID" 2>/dev/null; }
trap cleanup EXIT

sleep 3
curl -s http://127.0.0.1:8787/_state >/dev/null && echo "[e2e] ✓ control plane up" || { echo "[e2e] ✗ control plane DOWN"; cat "$LOG/ctrl.log"; exit 1; }
grep -qiE 'listening' "$LOG/ccr.log" && echo "[e2e] ✓ ccr ingress up" || { echo "[e2e] ✗ ccr ingress DOWN"; cat "$LOG/ccr.log"; exit 1; }

echo "[e2e] queue-work → orchestrator spawns the real worker"
node "$RC/drive.mjs" queue-work sess_e2e >/dev/null
bash "$CCR/e2e-inject.sh" "$PROMPT" 60      # waits for sse-open, then drives a real turn
echo "[e2e] waiting for the turn to complete…"; sleep 12

echo "===== PROOF (worker uplink from the wire-log) ====="
python3 - "$WIRE" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    try: b = json.loads(line).get('body')
    except: continue
    if not b: continue
    try: obj = json.loads(b)
    except: continue
    for ev in obj.get('events', []):
        p = ev.get('payload', {})
        if p.get('type') == 'assistant':
            for blk in p.get('message', {}).get('content', []):
                if blk.get('type') == 'text' and blk.get('text','').strip():
                    print('assistant.text:', repr(blk['text'][:240]))
        if p.get('type') == 'result':
            print('result:', {k: p.get(k) for k in ('subtype','is_error','num_turns','total_cost_usd','result')})
PY
