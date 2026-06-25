#!/usr/bin/env bash
# run-with-standard-bun.sh — 实验:用「标准 bun + 提取出的资源」复刻 claude 二进制,
# 完全不跑那枚 229MB 专有可执行。
#
# 实测结论(详见 FINDINGS.md「standard-bun 实验」节):
#   claude 的功能性资源只有两类 ——
#     ① 整个 app = 一份纯 JS(refs/claude-code-<ver>/app.js,~17MB,extract-bundle.mjs 提取)
#     ② Bun.embeddedFiles 仅 2 个原生件:audio-capture.node / image-processor.node(共 ~2MB,可选音视频功能)
#   其余 229MB 是 Bun 引擎(~94MB,即 `bun` 本体)+ 字节码缓存 + 第二份 bundle 拷贝 + sourcemap。
#   => 标准 bun + app.js 即可跑通所有非 TUI 子命令(--version/--help/mcp ...);
#      把 2 个 .node 放到 app 探测的 ./vendor/<name>/<platform>/ 相对路径即补齐可选原生功能。
#
# 资源准备(一次性,产物落 gitignored 的 refs/):
#   1) node exp/.../extract-bundle.mjs           # 得 refs/claude-code-<ver>/app.js
#   2) 用 loader-hook dump 出 2 个 .node(见 FINDINGS「自提取」节):
#        CC_EXT=ext-dump.cjs DUMP_DIR=<dir> refs/claude-2.1.191-loaderhook --version
#
# 用法:  ./run-with-standard-bun.sh [claude 参数...]
#   例:  ./run-with-standard-bun.sh --version
#         ./run-with-standard-bun.sh mcp list
set -euo pipefail

VER="${CLAUDE_VER:-2.1.191}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"            # 仓库根
APP_JS="${APP_JS:-$ROOT/refs/claude-code-$VER/app.js}"
command -v bun >/dev/null || { echo "need bun in PATH" >&2; exit 1; }
[[ -f "$APP_JS" ]] || { echo "missing $APP_JS — run extract-bundle.mjs first" >&2; exit 1; }

# 自包含的外部入口:eval 出 app.js 的 CJS 工厂函数并调用(它是函数表达式、不自调;
# app 自检 Bun.embeddedFiles 决定 argv 切法,故此处不要动 process.argv)。
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/ext-app.cjs" <<EOF
const fs = require('node:fs'), path = require('node:path');
const APP = process.env.APP_JS;
const factory = (0, eval)(fs.readFileSync(APP, 'utf8'));
factory(module.exports, require, module, APP, path.dirname(APP));
EOF

exec env APP_JS="$APP_JS" bun "$TMP/ext-app.cjs" "$@"
