#!/usr/bin/env bash
# 端到端验证：起一个假后端（跑完关掉），注入错误，用隔离设置跑一次 claude -p，再汇总后端收到的请求与 mod 的日志行。
# Linux、macOS、Windows（Git Bash）通用。依赖：bash 5.1+、Python 3.9+、PATH 上的 claude；不需要 curl、rg、GNU timeout。
#
# 用法：tests/e2e.sh <失败次数> <422|ptl|401|529|cut|cut-partial> [prompt]
#   cut：HTTP 200 打开流、流里只有一个 error 事件（loki-ghcp-proxy 上游断流时的样子）；cut-partial：先吐一段文本再来这个 error 事件。
#   prompt 默认 "say PROBE-422"，测主循环；"say PROBE-SUB" 测 subagent；"say PROBE-WF" 测 workflow agent（要 EXTRA=--dangerously-skip-permissions）。
#   PLUGIN_DIR：要加载的 mod，默认本 mod；写 "-" 则不加 --plugin-dir、改用完整用户设置，验证已安装的那份。
#   EXTRA：追加给 claude 的参数，按空白切分，如 --settings <文件>；插件选项写在其中的 pluginConfigs["retry-failed-request@inline"].options。
#   E2E_TIMEOUT：claude 最多跑几秒，默认 110，到点就结束它并以 124 退出；0 表示不限时。不设内存上限。
#   CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK：默认 1，与用户的 settings.json 一致，断流直接报错、交给本 mod；设成 0 看 Claude Code 自己退回非流式重发一次的情形（那时本 mod 不必出手）。
#   E2E_PORT：假后端的端口，默认 18422；同一台机器上要并行跑（或 WSL 的 mirrored 网络把 WSL 刚用过的端口在 Windows 一侧暂时占着）时换一个。
#   E2E_OUT：产物目录，默认 ${TMPDIR:-/tmp}/retry-failed-request-e2e（Git Bash 的 /tmp 就是 %TEMP%）。插件是就地加载的，产物不能写进插件目录。
#   PYTHON：用哪个 Python，默认 PATH 上的 python3，没有再找 python。
# 产物：server.log（后端）、claude.out（claude 的输出）、debug.log（claude --debug-file，它旁边还会多一个 latest 链接）。
# 退出码：claude 的退出码；超时为 124；参数或环境不对为 2。

# 版本门槛放在最前，旧 bash 走到这里就停：下面用到 EPOCHREALTIME（5.0）和 wait -n -p（5.1），不为旧 bash 换写法。
if ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] < 501)); then
  printf 'e2e.sh 需要 bash 5.1+，当前是 %s。macOS 自带的 /bin/bash 是 3.2：brew install bash，并让它在 PATH 上排在 /bin 前面。\n' "$BASH_VERSION" >&2
  exit 2
fi
set -u -o pipefail

usage() { printf '%s\n' "$1" '用法：tests/e2e.sh <失败次数> <422|ptl|401|529|cut|cut-partial> [prompt]（选项见脚本头部）' >&2; exit 2; }
(($# >= 2 && $# <= 3)) || usage '参数个数不对。'
[[ $1 =~ ^[0-9]+$ ]] || usage "失败次数应为非负整数：$1"
[[ $2 =~ ^(422|ptl|401|529|cut|cut-partial)$ ]] || usage "错误类型应为 422、ptl、401、529、cut 或 cut-partial：$2"
limit=${E2E_TIMEOUT:-110}
[[ $limit =~ ^[0-9]+$ ]] || usage "E2E_TIMEOUT 应为非负整数秒数：$limit"
port=${E2E_PORT:-18422}
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) || usage "E2E_PORT 应为 1–65535 的端口号：$port"

if [[ -n ${PYTHON:-} ]]; then
  py=$PYTHON
elif ! py=$(command -v python3) && ! py=$(command -v python); then
  usage 'PATH 上没有 python3 或 python，用 PYTHON=<路径> 指定。'
fi
command -v claude >/dev/null || usage 'PATH 上没有 claude。'

script=${BASH_SOURCE[0]}
[[ $script == */* ]] || script=./$script
here=$(cd "${script%/*}" && pwd -P)
plugin_dir=${PLUGIN_DIR:-${here%/*}}
tmp=${TMPDIR:-/tmp}
out=${E2E_OUT:-${tmp%/}/retry-failed-request-e2e}
mkdir -p "$out" || exit 2

backend_pid='' claude_pid='' watchdog_pid=''
cleanup() {
  local pid
  for pid in "$claude_pid" "$watchdog_pid" "$backend_pid"; do
    [[ -n $pid ]] && kill "$pid" 2>/dev/null
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 总是自己起后端：复用别人起的，汇总读到的就不是这次的日志。它占到端口后打一行 ready；占不到就报错退出，这边读到 EOF。
exec {backend_out}< <(exec "$py" -I -X utf8 "$here/fake-backend.py" "$port" "$out/server.log" "$1" "$2")
backend_pid=$!
# Windows 上的 Python 往管道写的是 CRLF，比较前去掉 \r。
if ! read -r -t 30 -u "$backend_out" line || [[ ${line%$'\r'} != ready ]]; then
  echo "假后端没起来（上面是它的报错）；端口被占时可用 E2E_PORT 换一个。" >&2
  exit 2
fi

read -r -a extra <<<"${EXTRA:-}"
if [[ $plugin_dir == - ]]; then src=(); else src=(--plugin-dir "$plugin_dir" --setting-sources ''); fi
export ANTHROPIC_BASE_URL=http://127.0.0.1:$port ANTHROPIC_AUTH_TOKEN=dummy DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
# 显式给出，免得结果随调用者的环境变：这个会话的 settings.json env 会传进来，别处的 shell 里则没有。
export CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=${CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK:-1}
: >"$out/debug.log"
start=${EPOCHREALTIME//[!0-9]/}
# EXTRA 排在本 mod 之前：其中 --plugin-dir 加载的插件在 hook 链上处于外层，先于本 mod 看到事件（tests/slow-collector 就靠这个）。
claude -p "${3:-say PROBE-422}" "${extra[@]}" "${src[@]}" --strict-mcp-config --no-session-persistence --model claude-sonnet-4-5 --debug-file "$out/debug.log" >"$out/claude.out" 2>&1 &
claude_pid=$!
if ((limit > 0)); then
  # 纯 bash 的看门狗：不依赖 GNU timeout（macOS 默认没有，Windows 上还有个同名的 timeout.exe）。
  sleep "$limit" &
  watchdog_pid=$!
  wait -n -p finished "$claude_pid" "$watchdog_pid"
  status=$?
  if [[ $finished == "$watchdog_pid" ]]; then
    kill "$claude_pid" 2>/dev/null
    wait "$claude_pid"
    status=124
    echo "claude 跑了 $limit s 还没结束，已结束它（E2E_TIMEOUT 可调，0 不限时）。" >&2
  else
    kill "$watchdog_pid" 2>/dev/null
  fi
  watchdog_pid=''
else
  wait "$claude_pid"
  status=$?
fi
claude_pid=''
elapsed=$(((${EPOCHREALTIME//[!0-9]/} - start) / 100000))
tail -n 8 "$out/claude.out"
printf 'elapsed: %d.%d s\n' $((elapsed / 10)) $((elapsed % 10))

kill "$backend_pid" 2>/dev/null
backend_pid=''
"$py" -I -X utf8 "$here/report.py" "$out/server.log" "$out/debug.log"
exit "$status"
