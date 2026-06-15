#!/usr/bin/env bash
# 从二进制按字面串提取字节上下文窗口（逆向研究用）。
# 二进制路径来源：环境变量 BINARY，或本地 ../findings/binary-path.txt（后者已 gitignore）。
set -euo pipefail
B="${BINARY:-$(cat "$(dirname "$0")/../findings/binary-path.txt" 2>/dev/null || true)}"
[ -n "${B:-}" ] && [ -e "$B" ] || { echo "用法：BINARY=/path/to/claude bash $0 <字面串> [窗口字节]" >&2; exit 2; }
PAT="$1"; WIN="${2:-1200}"
grep -aobF -- "$PAT" "$B" | while IFS=: read -r off _; do
  start=$(( off > WIN ? off - WIN : 0 ))
  echo "===== offset $off ====="
  dd if="$B" bs=1 skip="$start" count=$(( WIN*2 )) 2>/dev/null | tr -c '[:print:]\n' '.'
  echo
done
