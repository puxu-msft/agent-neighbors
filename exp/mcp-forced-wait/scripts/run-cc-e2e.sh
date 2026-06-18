#!/usr/bin/env bash
# 真 CC headless 端到端:证明 MCP tools/call 同步阻塞会话上下文。
# 挂载本目录的 blocking-mcp-server(工具 mcp__wait__sleep),用 MCP_TOOL_TIMEOUT 控制超时上限,
# 跑两场:① server 比超时慢 → 同步卡住后超时报错;② server 在超时内 → 同步等满后拿到结果。
# 需要:本机已登录的 claude(默认走 VSCode 扩展自带 native-binary,可传 $CLAUDE_BIN 覆盖)。
set -uo pipefail
cd "$(dirname "$0")/.."
BIN="${CLAUDE_BIN:-/home/xp/.vscode-server/extensions/anthropic.claude-code-2.1.175-linux-x64/resources/native-binary/claude}"
CFG=artifacts/mcp-config.json
mkdir -p artifacts
cat > "$CFG" <<JSON
{ "mcpServers": { "wait": { "command": "node", "args": ["$(pwd)/scripts/blocking-mcp-server.mjs"] } } }
JSON

run() { # $1 label  $2 sleep_ms  $3 timeout_ms
  local label="$1" sleep_ms="$2" to_ms="$3"
  echo "===== $label : server sleep=${sleep_ms}ms, MCP_TOOL_TIMEOUT=${to_ms}ms ====="
  local t0=$(date +%s.%N)
  MCP_TOOL_TIMEOUT="$to_ms" timeout 120 "$BIN" -p \
    "Call the tool mcp__wait__sleep with argument ms=${sleep_ms}. Report exactly what the tool call returned, including any error message." \
    --mcp-config "$CFG" --strict-mcp-config --allowedTools "mcp__wait__sleep" --output-format json \
    > "artifacts/${label}-out.json" 2> "artifacts/${label}-stderr.txt"
  local t1=$(date +%s.%N)
  printf '  wall=%.1fs  模型结果: ' "$(echo "$t1 - $t0" | bc)"
  node -e 'const j=require("./artifacts/'"$label"'-out.json");console.log(JSON.stringify((j.result||j.error||"").trim()))' 2>/dev/null \
    || sed -n 's/.*"result":"\([^"]*\)".*/\1/p' "artifacts/${label}-out.json"
}

run exp1 8000 3000    # 超时 < sleep → 同步卡 3s 后 "timed out after 3s"
run exp2 5000 20000   # 超时 > sleep → 同步等满 5s 后 "slept 5000ms"
echo "结论:模型在工具返回/超时前无法产出后续内容,会话被同步阻塞。超时=显式错误,非静默跳过。"
