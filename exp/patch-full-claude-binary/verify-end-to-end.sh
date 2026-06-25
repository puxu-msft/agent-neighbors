#!/usr/bin/env bash
# verify-end-to-end.sh — 一键复现「等长 loader-hook → 二进制加载外部 bundle」。
# 从干净 .bak 拷一个副本(绝不碰 live),打桩,跑 --version 做对照/注入两组。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
LIVE="$(readlink -f "$(command -v claude)")"        # 例如 .../versions/2.1.191
BAK="${LIVE}.bak"
WORK="$(mktemp -d)"
COPY="${WORK}/claude-poc"
EXT="${WORK}/cc-ext.cjs"

cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

SRC="$LIVE"
if [[ -f "$BAK" ]]; then SRC="$BAK"; fi    # 优先从干净 .bak 打
echo "[verify] copying clean source: $SRC"
cp "$SRC" "$COPY"

cp "${HERE}/cc-ext.example.cjs" "$EXT"

echo "[verify] patching the COPY (live binary untouched) ..."
node "${HERE}/patch-loader-hook.mjs" "$COPY"

echo
echo "=== control: CC_EXT unset (should behave normally) ==="
"$COPY" --version

echo
echo "=== experimental: CC_EXT -> external on-disk bundle ==="
CC_EXT="$EXT" "$COPY" --version

echo
echo "=== edit external, rerun (no repatch / no rebuild) ==="
printf '\nconsole.error(">>> edited externally, binary untouched: 2+2=" + (2+2));\n' >> "$EXT"
CC_EXT="$EXT" "$COPY" --version

echo
echo "[verify] done. (work dir ${WORK} auto-removed)"
