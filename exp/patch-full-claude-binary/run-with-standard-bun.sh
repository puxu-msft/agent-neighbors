#!/usr/bin/env bash
# run-with-standard-bun.sh — 用「标准 bun + 提取出的资源」完整复刻 claude,完全不跑那枚
# 229MB 专有可执行。实测达成**完整功能等价**(CLI 子命令 + 交互 TUI + doctor + 原生模块)。
#
# claude 的功能性资源只有两类(详见 FINDINGS.md):
#   ① 整个 app = 一份纯 JS:refs/claude-code-<ver>/app.js(~17MB,extract-bundle.mjs 提取)。
#      含 Ink/yoga 布局(内联,故 TUI 零外部资产即渲染)。
#   ② Bun.embeddedFiles 仅 2 个原生件:audio-capture.node / image-processor.node(~2MB)。
#      app 用 require("/$bunfs/root/<name>.node") 加载 → 本脚本把该虚拟前缀**重定向**到 RES_DIR。
#   其余 ~210MB 是 Bun 引擎(=bun 本体)+ 字节码 + 第二份 bundle 拷贝 + sourcemap,全冗余。
#   ripgrep 不必带:app 回退到系统 rg(command -v rg)。
#
# 资源准备(一次性,产物落 gitignored 的 refs/):
#   1) node ../remote-control/tools/extract-bundle.mjs        # -> refs/claude-code-<ver>/app.js
#   2) 用 loader-hook 让 claude 吐出 2 个 .node 到 RES_DIR:
#        cp "$(readlink -f "$(command -v claude)").bak" refs/claude-<ver>-loaderhook
#        node patch-loader-hook.mjs refs/claude-<ver>-loaderhook
#        CC_EXT="$PWD/dump-embedded-resources.cjs" DUMP_DIR="$RES_DIR" \
#          refs/claude-<ver>-loaderhook --version
#
# 用法:  RES_DIR=/abs/resources ./run-with-standard-bun.sh [claude 参数...]
#   交互 TUI 需真 TTY:直接在终端跑(别管道);非交互验证见 FINDINGS 的 PTY 探针。
set -euo pipefail

VER="${CLAUDE_VER:-2.1.191}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
APP_JS="${APP_JS:-$REPO/refs/claude-code-$VER/app.js}"
RES_DIR="${RES_DIR:-$ROOT/refs/standalone/resources}"   # 放 audio-capture.node / image-processor.node

command -v bun >/dev/null || { echo "need bun in PATH" >&2; exit 1; }
[[ -f "$APP_JS" ]] || { echo "missing $APP_JS — run extract-bundle.mjs first" >&2; exit 1; }
[[ -d "$RES_DIR" ]] || echo "[warn] RES_DIR $RES_DIR missing — native audio/image features will be unavailable (CLI/TUI still work)" >&2

# 自包含外部入口:eval app.js 的 CJS 工厂并调用;把 /$bunfs/root/ 重定向到 RES_DIR,
# 使 require("/$bunfs/root/X.node") 解析到提取出的原生件。app 自检 Bun.embeddedFiles 决定
# argv 切法,故不要动 process.argv。
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/ext-app.cjs" <<EOF
const fs = require('node:fs'), path = require('node:path');
const APP = process.env.APP_JS, RES = process.env.RES_DIR;
let src = fs.readFileSync(APP, 'utf8');
if (RES) src = src.split('/\$bunfs/root/').join(RES.replace(/\/?\$/, '') + '/');
const factory = (0, eval)(src);
factory(module.exports, require, module, APP, path.dirname(APP));
EOF

exec env APP_JS="$APP_JS" RES_DIR="$RES_DIR" bun "$TMP/ext-app.cjs" "$@"
