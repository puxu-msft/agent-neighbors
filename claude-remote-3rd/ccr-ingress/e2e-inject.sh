#!/usr/bin/env bash
# claude-remote-3rd/ccr-ingress/e2e-inject.sh — E2E 联调用:等 worker SSE 连上本 ingress,再注入一条 user turn。
# 供 olive-hawk 的 orchestrator 在 spawn worker 后调用(数据面这半的 glue)。
#
#   用法: ./e2e-inject.sh "<prompt 文本>"  [超时秒,默认30]
#   前置: server.mjs 已在 CCR_TLS=1 CCR_PORT=8788 跑;/etc/hosts 有 claude-staging.fedstart.com→127.0.0.1。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HOST="claude-staging.fedstart.com"; PORT="${CCR_PORT:-8788}"
CA="${HERE}/certs/cert.pem"
WIRE="${HERE}/findings/wire-log.jsonl"
PROMPT="${1:?用法: e2e-inject.sh '<prompt>' [超时秒]}"
DEADLINE=$(( SECONDS + ${2:-30} ))

# 1) 等 worker 的 SSE 连上(wire-log 出现 sse-open)
echo "[e2e-inject] 等 worker SSE 连上…" >&2
until grep -q '"dir":"sse-open"' "$WIRE" 2>/dev/null; do
  [[ $SECONDS -ge $DEADLINE ]] && { echo "[e2e-inject] ✗ 超时:worker 没连上 ingress" >&2; exit 1; }
  sleep 0.3
done
echo "[e2e-inject] ✓ worker 已连,注入 user turn" >&2

# 2) 注入(server 会包成 client_event SSE 帧推给该 worker)
MSG=$(printf '{"type":"user","message":{"role":"user","content":[{"type":"text","text":%s}]}}' \
  "$(printf '%s' "$PROMPT" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')")
RESP=$(curl -s --cacert "$CA" --resolve "${HOST}:${PORT}:127.0.0.1" \
  -X POST "https://${HOST}:${PORT}/__inject" --data-binary "$MSG")
echo "[e2e-inject] /__inject → $RESP" >&2
