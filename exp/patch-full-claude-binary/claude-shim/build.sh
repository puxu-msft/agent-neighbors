#!/usr/bin/env bash
# build.sh — 生成 claude-shim 发行布局到 gitignored 的 ../refs/shim-dist/。
#
# 产物(专有衍生,不入库):
#   shim-dist/claude-shim                       编译的极简入口(= bun 引擎 + claude-shim-entry.js)
#   shim-dist/claude-resources/loader.js        外部 loader(本目录 loader.js 的拷贝)
#   shim-dist/claude-resources/app.js           提取的 app bundle(refs/claude-code-<ver>/app.js)
#   shim-dist/claude-resources/audio-capture.node
#   shim-dist/claude-resources/image-processor.node
#
# 依赖(一次性,见 ../FINDINGS.md):
#   - refs/claude-code-<ver>/app.js          ← extract-bundle.mjs
#   - 两个 .node                              ← dump-embedded-resources.cjs(默认从 refs/thin-loader-exp/dumped 取)
#
# 用法:  ./build.sh
#   可选 env:  CLAUDE_VER(默认 2.1.191) / NATIVES_DIR / DIST
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
VER="${CLAUDE_VER:-2.1.191}"
DIST="${DIST:-$HERE/../refs/shim-dist}"
APPJS="${APPJS:-$REPO/refs/claude-code-$VER/app.js}"
NATIVES_DIR="${NATIVES_DIR:-$HERE/../refs/thin-loader-exp/dumped}"

command -v bun >/dev/null || { echo "need bun in PATH" >&2; exit 1; }
[[ -f "$APPJS" ]] || { echo "missing $APPJS — run extract-bundle.mjs first" >&2; exit 1; }
for n in audio-capture.node image-processor.node; do
  [[ -f "$NATIVES_DIR/$n" ]] || { echo "missing $NATIVES_DIR/$n — run dump-embedded-resources.cjs first" >&2; exit 1; }
done

rm -rf "$DIST"; mkdir -p "$DIST/claude-resources"
echo "[build] compiling claude-shim ..."
bun build --compile "$HERE/claude-shim-entry.js" --outfile "$DIST/claude-shim" >/dev/null

echo "[build] assembling claude-resources/ ..."
cp "$HERE/loader.js"                 "$DIST/claude-resources/loader.js"
cp "$APPJS"                          "$DIST/claude-resources/app.js"
cp "$NATIVES_DIR/audio-capture.node" "$DIST/claude-resources/"
cp "$NATIVES_DIR/image-processor.node" "$DIST/claude-resources/"

echo "[build] done -> $DIST"
find "$DIST" -maxdepth 2 -type f -printf '  %10s  %P\n' | sort -k2
echo "[build] run:  $DIST/claude-shim --version"
