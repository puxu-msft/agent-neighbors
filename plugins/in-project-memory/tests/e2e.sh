#!/usr/bin/env bash
# 端到端验证 in-project-memory：每个场景在临时目录里搭好假的配置目录（CLAUDE_CONFIG_DIR）、假的主目录与项目，经 --plugin-dir 加载本 mod 跑 claude -p /cost（本地命令，不调模型），再核对文件与汇报。不碰真实的 ~/.claude。
# Linux、macOS、Windows（Git Bash）通用：在 Linux、macOS 上走 /bin/sh 那条路，在 Windows 上走 powershell.exe 那条路。依赖：bash 5.1+、git、PATH 上的 claude。每次启动 claude 约 4 s，全跑约 10 次。
#
# 用法：tests/e2e.sh [场景...]   不给则全跑；场景名即下方 scenario_ 之后的部分。
# 产物：全部通过时删掉临时根目录；有失败或 KEEP=1 时保留并打印它的路径，每次启动的调试日志在各场景目录的 debug-<n>.log。
# 退出码：0 全部通过，1 有失败，2 参数或环境不对。

if ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] < 501)); then
  printf 'e2e.sh 需要 bash 5.1+，当前是 %s。macOS 自带的 /bin/bash 是 3.2：brew install bash，并让它在 PATH 上排在 /bin 前面。\n' "$BASH_VERSION" >&2
  exit 2
fi
set -u -o pipefail
for tool in claude git; do command -v "$tool" >/dev/null || { echo "PATH 上没有 $tool。" >&2; exit 2; }; done

script=${BASH_SOURCE[0]}
[[ $script == */* ]] || script=./$script
here=$(cd "${script%/*}" && pwd -P)
plugin=${here%/*}
tmp=${TMPDIR:-/tmp}
root=$(mktemp -d "${tmp%/}/ipm-e2e.XXXXXX") && root=$(cd "$root" && pwd -P) || exit 2

# claude.exe 看到的路径：Windows 上把 MSYS 路径换成原生的，别处原样。
if command -v cygpath >/dev/null; then native() { cygpath -w "$1"; }; else native() { printf '%s' "$1"; }; fi
# Claude Code 给项目目录取的名字（临时路径都远短于 200 字符，用不到截断加哈希那一支）。
key() { local p; p=$(native "$1"); printf '%s' "${p//[^a-zA-Z0-9]/-}"; }
# 写进 JSON 字符串、或拿来在 JSON 里找的路径。
json_path() { local p; p=$(native "$1"); p=${p//\\/\\\\}; printf '%s' "${p//\"/\\\"}"; }

failures=0
check() {
  if "${@:2}"; then printf '  ok   %s\n' "$1"; else printf '  FAIL %s\n' "$1"; failures=$((failures + 1)); fi
}
absent() { [[ ! -e $1 && ! -L $1 ]]; }
matches() { compgen -G "$1" >/dev/null; }
# 目录不在，或在但空着：新设置要到下次启动才生效，本次启动里 Claude Code 可能又把默认目录建出来，空的由下次启动顺手删掉。
emptied() { absent "$1" || [[ -z $(ls -A -- "$1") ]]; }
lacks() { ! grep -qF -- "$1" "${@:2}"; }
setting_is() { grep -qF -- "\"autoMemoryDirectory\": \"$(json_path "$2")\"" "$1"; }

# 新场景：自己的配置目录、主目录、日志计数。
sandbox() {
  sb=$root/$1 cfg=$root/$1/cfg home=$root/$1/home n=0
  mkdir -p "$cfg" "$home"
  printf '%s\n' "== $1"
}
old_dir() { printf '%s/projects/%s/memory' "$cfg" "$(key "$1")"; }
repo() { mkdir -p "$1" && git -C "$1" init -q && git -C "$1" -c user.name=e2e -c user.email=e2e@example.invalid commit -q --allow-empty -m init; }

# 在 $1 里起一次 claude；配置目录、主目录取当前场景的。日志写进 $log。
launch() {
  n=$((n + 1)) log=$sb/debug-$n.log
  # API 指向本机一个没人监听的端口、不重试、关掉非必要流量：/cost 不调模型，测试也不该往外发任何请求，万一发了也立刻失败。
  # Git Bash 会把 /cost 当路径改写成 Windows 路径，claude 就当它是提示词去调模型：关掉参数改写，路径参数已经由 native 转好。
  (cd "$1" && CLAUDE_CONFIG_DIR=$(native "$cfg") HOME=$home USERPROFILE=$(native "$home") ANTHROPIC_API_KEY=dummy \
    ANTHROPIC_BASE_URL=http://127.0.0.1:47311 CLAUDE_CODE_MAX_RETRIES=0 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 \
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' \
    claude -p /cost --plugin-dir "$(native "$plugin")" --strict-mcp-config --no-session-persistence --debug-file "$(native "$log")" >"$sb/out-$n.txt" 2>&1) ||
    printf '  (claude 以 %s 退出，见 %s)\n' "$?" "$sb/out-$n.txt"
}

scenario_first_launch() {
  sandbox first_launch
  local p=$sb/proj mem old
  repo "$p"
  mem=$p/.claude/memory old=$(old_dir "$p")
  mkdir -p "$mem" "$old"
  printf 'index A\n' >"$mem/MEMORY.md"
  printf 'same\n' >"$mem/a.md"
  printf 'index B\n' >"$old/MEMORY.md"
  printf 'same\n' >"$old/a.md"
  printf 'new\n' >"$old/b.md"
  launch "$p"
  check '设置写进启动目录的 settings.local.json' setting_is "$p/.claude/settings.local.json" "$mem"
  check '新文件搬了过来' test -f "$mem/b.md"
  check '项目里原有的 MEMORY.md 没被覆盖' grep -qx 'index A' "$mem/MEMORY.md"
  check '撞名而内容不同的改名并存' matches "$mem/MEMORY.merged-*.md"
  check '同名同字节的只留一份' test "$(compgen -G "$mem/a*" | wc -l)" -eq 1
  check '默认目录里不剩东西' emptied "$old"
  check '汇报写明设置、搬了、去重、改名' grep -qF 'moved 1, dropped 1 identical, renamed 1 on collision (MEMORY.md -> MEMORY.merged-' "$log"
  launch "$p"
  check '第二次启动不出声' lacks '[project-memory]' "$log"
  check '空的默认目录第二次启动时删掉' absent "$old"
  # 还开着、仍写旧路径的会话又写了一个文件：下次启动并过来。
  mkdir -p "$old"
  printf 'late\n' >"$old/c.md"
  launch "$p"
  check '旧路径上后写的文件下次启动并过来' test -f "$mem/c.md"
  check '并完再删默认目录' absent "$old"
  check '这次只汇报合并，不再写设置' lacks 'set autoMemoryDirectory' "$log"
}

scenario_fresh_project() {
  sandbox fresh_project
  local p=$sb/proj
  repo "$p"
  launch "$p"
  check '没有设置文件时新建它' setting_is "$p/.claude/settings.local.json" "$p/.claude/memory"
  check '只汇报写了设置' grep -qF '[project-memory] set autoMemoryDirectory' "$log"
  check '没有默认目录就不提合并' lacks 'merged' "$log"
}

scenario_keeps_other_settings() {
  sandbox keeps_other_settings
  local p=$sb/proj
  repo "$p"
  mkdir -p "$p/.claude"
  printf '{\n  "permissions": { "allow": ["Read"] }\n}\n' >"$p/.claude/settings.local.json"
  launch "$p"
  check '写入设置' setting_is "$p/.claude/settings.local.json" "$p/.claude/memory"
  check '原有的键保留' grep -qF '"Read"' "$p/.claude/settings.local.json"
  check '没有留下临时文件' test -z "$(compgen -G "$p/.claude/settings.local.json.*.tmp")"
}

scenario_worktree() {
  sandbox worktree
  local m=$sb/main w=$sb/wt old
  repo "$m"
  git -C "$m" worktree add -q "$w" -b wt
  old=$(old_dir "$m")
  mkdir -p "$old"
  printf 'x\n' >"$old/x.md"
  launch "$w"
  check '设置写进 worktree 自己的 settings.local.json' setting_is "$w/.claude/settings.local.json" "$m/.claude/memory"
  check '记忆并到主工作树（它原本还没有 .claude/memory）' test -f "$m/.claude/memory/x.md"
  check '按主工作树取 key 的默认目录里不剩东西' emptied "$old"
  check '主工作树的设置没被动' absent "$m/.claude/settings.local.json"
}

scenario_leaves_alone() {
  sandbox leaves_alone
  local p old
  # 仓库里的子目录：不是根，不动。
  p=$sb/sub_repo
  repo "$p"
  mkdir -p "$p/sub"
  launch "$p/sub"
  check '子目录启动：不写设置' absent "$p/sub/.claude/settings.local.json"
  check '子目录启动：仓库根也不写' absent "$p/.claude/settings.local.json"
  # 主目录：不动。
  launch "$home"
  check '在主目录启动：不写设置' absent "$home/.claude/settings.local.json"
  # 本地设置已指向别处：不动，旧记忆也不搬。
  p=$sb/foreign
  repo "$p"
  old=$(old_dir "$p")
  mkdir -p "$p/.claude" "$old"
  printf 'z\n' >"$old/z.md"
  printf '{ "autoMemoryDirectory": "%s" }\n' "$(json_path "$sb/elsewhere")" >"$p/.claude/settings.local.json"
  cp "$p/.claude/settings.local.json" "$sb/foreign.expected"
  launch "$p"
  check '设置指向别处：设置原样' cmp -s "$sb/foreign.expected" "$p/.claude/settings.local.json"
  check '设置指向别处：旧记忆不搬' test -f "$old/z.md"
  # 项目设置里已有这项：不动。
  p=$sb/project_level
  repo "$p"
  mkdir -p "$p/.claude"
  printf '{ "autoMemoryDirectory": "%s" }\n' "$(json_path "$sb/elsewhere")" >"$p/.claude/settings.json"
  launch "$p"
  check '项目设置已有：不写本地设置' absent "$p/.claude/settings.local.json"
  check '以上都不出声' lacks '[project-memory]' "$sb"/debug-*.log
}

scenario_unparseable() {
  sandbox unparseable
  local p=$sb/proj old
  repo "$p"
  old=$(old_dir "$p")
  mkdir -p "$p/.claude" "$old"
  printf 'w\n' >"$old/w.md"
  printf '{ not json\n' >"$p/.claude/settings.local.json"
  launch "$p"
  check '解析不了就告警' grep -qF '[project-memory] skipped: cannot parse' "$log"
  check '设置文件原样' grep -qx '{ not json' "$p/.claude/settings.local.json"
  check '旧记忆不搬' test -f "$old/w.md"
}

all=(first_launch fresh_project keeps_other_settings worktree leaves_alone unparseable)
if (($#)); then selected=("$@"); else selected=("${all[@]}"); fi
for s in "${selected[@]}"; do
  declare -F "scenario_$s" >/dev/null || { echo "没有场景 $s；可选：${all[*]}" >&2; exit 2; }
done
for s in "${selected[@]}"; do "scenario_$s"; done

if ((failures == 0)); then
  echo "全部通过"
  [[ ${KEEP:-} == 1 ]] && echo "产物：$root" || rm -rf -- "$root"
  exit 0
fi
echo "$failures 项失败；产物：$root"
exit 1
