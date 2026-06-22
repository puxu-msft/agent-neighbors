#!/usr/bin/env bash

# 此壳仅为保留惯用入口名 `find-session.sh`，并确保从任意 cwd 都能找到 .mjs。
# 完整用法见 `find-session.sh --help`。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/find-session.mjs" "$@"
