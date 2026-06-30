#!/usr/bin/env bash
# claude-remote-3rd/ccr-ingress/probe.sh — 黑盒自举的 oracle:按需从 claude 二进制抽协议上下文。
# 薄封装 ../../exp/notify-mechanism/scripts/ctx.sh。
#   用法: ./probe.sh '<字面串>' [窗口字节]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CTX="${HERE}/../../exp/notify-mechanism/scripts/ctx.sh"

# 默认指向当前装着的最新 claude 原生二进制(可用 BINARY= 覆盖)
if [[ -z "${BINARY:-}" ]]; then
  BINARY="$(ls -t "$HOME"/.vscode-server/extensions/anthropic.claude-code-*-linux-x64/resources/native-binary/claude 2>/dev/null | head -1)"
fi
export BINARY

if [[ -z "${BINARY:-}" || ! -x "${BINARY}" ]]; then
  echo "找不到 claude 二进制;用 BINARY=/path/to/claude 指定" >&2
  exit 1
fi

bash "$CTX" "$@"
