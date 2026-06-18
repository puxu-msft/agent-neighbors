#!/usr/bin/env bash
# 从 CC 编译二进制(Bun 单文件 ELF,JS 明文嵌 .bun 段)里提取 MCP 超时策略常量。
# 用法: ./probe-cc-timeout.sh [path-to-claude-binary]
# 默认探针对象是本机 VSCode 扩展自带的 native-binary。换 CC 版本时改这里。
set -euo pipefail
BIN="${1:-/home/xp/.vscode-server/extensions/anthropic.claude-code-2.1.175-linux-x64/resources/native-binary/claude}"
[ -f "$BIN" ] || { echo "二进制不存在: $BIN" >&2; exit 1; }
echo "# 探针对象: $BIN"
echo "# 大小: $(stat -c %s "$BIN") bytes"
echo

echo "## 1. per-server timeout 字段的文档串(权威语义)"
grep -aoE 'Per-server tool-call timeout.{170}' "$BIN" | head -1
echo

echo "## 2. 超时解析函数 ek5(stdio tools/call 用)"
grep -aoE 'function ek5\(H\)\{.{170}' "$BIN" | head -1
echo

echo "## 3. 常量"
echo -n "  tk5(ek5 默认,无任何设置时)= "; grep -aoE 'tk5=[0-9e.]+' "$BIN" | head -1 | cut -d= -f2
echo -n "  sn7(硬上限/clamp 顶)        = "; grep -aoE 'sn7=[0-9]+'   "$BIN" | head -1 | cut -d= -f2
echo -n "  in7(远程/SSE 默认)          = "; grep -aoE 'in7=[0-9]+'   "$BIN" | head -1 | cut -d= -f2
echo

echo "## 4. tools/call 的 race 结构(超时 = reject 成显式错误,非静默跳过)"
grep -aoE 'let W=ek5\(q\).{170}' "$BIN" | head -1
echo

echo "## 5. 30s 看门狗真相:是心跳日志,不是 30s 中止(中止需 armedAt>0 且 >90s)"
python3 - "$BIN" <<'PY'
import sys
d=open(sys.argv[1],'rb').read()
i=d.find(b'"MCP transport lost mid-call"')
print("  offset", i)
print("  ", repr(d[i-300:i+30]))
PY
