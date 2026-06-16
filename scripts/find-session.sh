#!/usr/bin/env bash
# find-session.sh — 薄启动壳：转发到同目录的 find-session.mjs。
#
# 真正的实现（参数解析、数据读取、渲染、退出码）都在 find-session.mjs，便于单测复用；
# 此壳仅为保留惯用入口名 `find-session.sh`，并确保从任意 cwd 都能找到 .mjs。
# 完整用法见 `find-session.sh --help`。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/find-session.mjs" "$@"
