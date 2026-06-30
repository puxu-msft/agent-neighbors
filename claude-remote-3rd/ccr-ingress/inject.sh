#!/usr/bin/env bash
# claude-remote-3rd/ccr-ingress/inject.sh — L2/L3:worker 连上并 idle 后,经 /__inject 下推一条 stream-json 消息,观测 worker 是否 ingest(SSE 收到)+ 处理/回放(POST 回 .../worker/events)。
#
# 注入载荷:$1=payload 文件(默认 claude-remote-3rd/ccr-ingress/payloads/l2-user.json)。
# 前置同 l1.sh:/etc/hosts 把 claude-staging.fedstart.com → 127.0.0.1。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HOST="claude-staging.fedstart.com"; PORT="${CCR_PORT:-8788}"
SID="${CCR_SESSION_ID:-ccr-inj-$$}"
WSURL="wss://${HOST}:${PORT}/v2/session_ingress/ws/${SID}"
CA="${HERE}/certs/cert.pem"
PAYLOADS=("$@"); [[ ${#PAYLOADS[@]} -eq 0 ]] && PAYLOADS=("${HERE}/payloads/l2-user.json")
CLAUDE_BIN="${CLAUDE_BIN:-$(ls -t "$HOME"/.vscode-server/extensions/anthropic.claude-code-*-linux-x64/resources/native-binary/claude 2>/dev/null | head -1)}"

[[ "$(getent hosts "$HOST" | awk '{print $1}' | head -1)" == "127.0.0.1" ]] || { echo "✗ 需 /etc/hosts: 127.0.0.1 $HOST" >&2; exit 2; }
for P in "${PAYLOADS[@]}"; do [[ -f "$P" ]] || { echo "✗ 载荷文件不存在: $P" >&2; exit 2; }; done
echo "✓ host ok; payloads=${PAYLOADS[*]}" >&2

: > "${HERE}/findings/wire-log.jsonl"
DBG="${HERE}/findings/child-debug.log"; : > "$DBG"

CCR_TLS=1 CCR_PORT="$PORT" bun "${HERE}/server.mjs" >"${HERE}/findings/server.log" 2>&1 &
SRV_PID=$!
SCRATCH="$(mktemp -d /tmp/ccr-scratch.XXXXXX)"; CFGDIR="$(mktemp -d /tmp/ccr-cfg.XXXXXX)"
cleanup(){ kill "$SRV_PID" "${WORKER_PID:-}" 2>/dev/null; rm -rf "$SCRATCH" "$CFGDIR"; }
trap cleanup EXIT
sleep 1.2
ss -ltn 2>/dev/null | grep -q ":${PORT} " || { echo "✗ ingress 没起来" >&2; exit 1; }

# 拉 worker(后台),等它连上并 idle
# CCR_FAKE_INFERENCE=1:把 ANTHROPIC_BASE_URL 也指向假 server → 回合在推理处快速中止(零计费),
# 但 ingest 记录(promptSource/origin)照样先回流,可免费迭代 L3。
FAKE_INF_ENV=()
if [[ "${CCR_FAKE_INFERENCE:-0}" == "1" ]]; then
  FAKE_INF_ENV=(ANTHROPIC_BASE_URL="https://${HOST}:${PORT}")
  echo "  (推理桩开:ANTHROPIC_BASE_URL→假 server,回合零计费)" >&2
fi
env -C "$SCRATCH" \
  CLAUDE_CONFIG_DIR="$CFGDIR" CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE="ccr-poc-test" \
  NODE_EXTRA_CA_CERTS="$CA" "${FAKE_INF_ENV[@]}" \
  CLAUDE_CODE_ENVIRONMENT_KIND="bridge" CLAUDE_CODE_USE_CCR_V2="1" CLAUDE_CODE_WORKER_EPOCH="1" \
  CLAUDE_CODE_SESSION_ACCESS_TOKEN="poc-token" \
  SESSION_INGRESS_URL="https://${HOST}:${PORT}" CLAUDE_BRIDGE_OAUTH_TOKEN="poc-token" \
  "$CLAUDE_BIN" --print --sdk-url "$WSURL" --session-id "$SID" \
    --input-format stream-json --output-format stream-json --replay-user-messages --debug \
    >"$DBG" 2>&1 &
WORKER_PID=$!

# 等 SSE 流打开(worker idle、挂在 events/stream 上)
for i in $(seq 1 30); do
  grep -q '"dir":"sse-open"' "${HERE}/findings/wire-log.jsonl" && break
  sleep 0.3
done
grep -q '"dir":"sse-open"' "${HERE}/findings/wire-log.jsonl" || { echo "✗ worker 没连上 SSE" >&2; exit 1; }
echo "✓ worker SSE 已连,按序注入 ${#PAYLOADS[@]} 个载荷…" >&2
sleep 0.5

for P in "${PAYLOADS[@]}"; do
  INJ=$(curl -s --cacert "$CA" --resolve "${HOST}:${PORT}:127.0.0.1" \
    -X POST "https://${HOST}:${PORT}/__inject" --data-binary @"$P")
  echo "→ /__inject [$(basename "$P")] 返回: $INJ" >&2
  sleep "${CCR_GAP:-0.5}"
done

# 给 worker 时间 ingest + 处理/回放(真回合更久,用 CCR_WAIT 调)
sleep "${CCR_WAIT:-6}"

echo "===== wire-log(sse-push 注入 + worker POST 回执 = ingest/处理证据)=====" >&2
grep -E '"dir":"(sse-push|http-in)"' "${HERE}/findings/wire-log.jsonl" \
  | sed -E 's/"headers":\{[^}]*\},?//' | head -30
echo "===== child-debug 关键行(cli_sse_message_received / payload_type / queued / origin)=====" >&2
grep -iE 'sse_message_received|payload_type|queued|origin|replay|unexpected_event|filtered' "$DBG" | head -20
