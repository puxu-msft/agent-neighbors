#!/usr/bin/env bash
# claude-remote-3rd/ccr-ingress/l1.sh — L1 一键验证:本进程树内起 WSS 假 ingress + 按 worker spawn 契约拉真 claude,看它能否连上(ws-open)、注册、心跳。自管生命周期,避免后台任务被沙箱信号杀。
#
# 前置(用户代办一次,实验后还原):
#   /etc/hosts 加一行:  127.0.0.1   claude-staging.fedstart.com
#   验证: getent hosts claude-staging.fedstart.com  → 应得 127.0.0.1
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HOST="claude-staging.fedstart.com"           # gHf 白名单里的 approved host(你不会真用到的 FedStart 端点)
PORT="${CCR_PORT:-8788}"
SID="${CCR_SESSION_ID:-ccr-l1-$$}"
WSURL="wss://${HOST}:${PORT}/v2/session_ingress/ws/${SID}"
CA="${HERE}/certs/cert.pem"
CLAUDE_BIN="${CLAUDE_BIN:-$(ls -t "$HOME"/.vscode-server/extensions/anthropic.claude-code-*-linux-x64/resources/native-binary/claude 2>/dev/null | head -1)}"

# 前置校验:hosts 映射就位了吗?
RESOLVED="$(getent hosts "$HOST" | awk '{print $1}' | head -1)"
if [[ "$RESOLVED" != "127.0.0.1" ]]; then
  echo "✗ ${HOST} 解析到 '${RESOLVED:-(无)}',需为 127.0.0.1。" >&2
  echo "  请在 /etc/hosts 加:  127.0.0.1   ${HOST}" >&2
  exit 2
fi
echo "✓ ${HOST} → 127.0.0.1" >&2

: > "${HERE}/findings/wire-log.jsonl"
DBG="${HERE}/findings/child-debug.log"; : > "$DBG"

# 1) 起 WSS 假 ingress(本脚本子进程,退出时收回)
CCR_TLS=1 CCR_PORT="$PORT" bun "${HERE}/server.mjs" >"${HERE}/findings/server.log" 2>&1 &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null' EXIT
sleep 1.5
if ! ss -ltn 2>/dev/null | grep -q ":${PORT} "; then
  echo "✗ 假 ingress 没起来(看 findings/server.log)" >&2; exit 1
fi
echo "✓ WSS ingress on :${PORT}" >&2

# 2) 按 worker spawn 契约拉真 claude
SCRATCH="$(mktemp -d /tmp/ccr-scratch.XXXXXX)"; CFGDIR="$(mktemp -d /tmp/ccr-cfg.XXXXXX)"
echo "→ 拉 worker: --sdk-url ${WSURL}" >&2
timeout "${CCR_TIMEOUT:-20}" env -C "$SCRATCH" \
  CLAUDE_CONFIG_DIR="$CFGDIR" \
  CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE="ccr-poc-test" \
  NODE_EXTRA_CA_CERTS="$CA" \
  CLAUDE_CODE_ENVIRONMENT_KIND="bridge" \
  CLAUDE_CODE_USE_CCR_V2="1" \
  CLAUDE_CODE_WORKER_EPOCH="1" \
  CLAUDE_CODE_SESSION_ACCESS_TOKEN="poc-token" \
  SESSION_INGRESS_URL="https://${HOST}:${PORT}" \
  CLAUDE_BRIDGE_OAUTH_TOKEN="poc-token" \
  "$CLAUDE_BIN" --print --sdk-url "$WSURL" --session-id "$SID" \
    --input-format stream-json --output-format stream-json --replay-user-messages --debug \
    >"$DBG" 2>&1
echo "→ worker 退出 code=$? (124=timeout=没立刻被拒,好兆头)" >&2

# 3) 判定
echo "===== wire-log(找 ws-open / worker/register / keep_alive)=====" >&2
cat "${HERE}/findings/wire-log.jsonl"
echo "===== child-debug 关键行 =====" >&2
grep -iE 'sdk-url|approved|ccr|worker|register|ingress|websocket|connect|epoch|keep_alive|rejected' "$DBG" | head -25

rm -rf "$SCRATCH" "$CFGDIR"
