---
name: cc-binary-extraction-canonical
description: "How to read/RE the claude binary — use the contiguous-run + esbuild extractor, shared repo-root refs/"
metadata:
  node_type: memory
  type: reference
  originSessionId: fe3ff3bf-3e0f-4ed7-adac-3991232cacf5
---

逆向 `claude` 二进制(Bun `--compile` 单文件 exe)时:**整个 app 是末尾一整段连续可打印 UTF-8 的单个 CJS 模块**(2.1.191 在 binary offset 220006360,17.42MB,`// @bun @bun-cjs\n(function(exports,require,module,…){…})`,`node --check` 直接过)。别再用 `exp/cc-internals/tools/extract.mjs` 那种「扫全二进制→680 个碎片拼 20MB→dd 按 byte offset 开窗」的旧法(碎、offset 不稳、`format.mjs` 启发式不保证可解析)。

**用** `claude-remote-3rd/control/tools/extract-bundle.mjs`:抓最大连续可打印段 → `app.js`(忠实),再 `esbuild.transformSync(code,{minify:false})` 从 AST 重排 → `app.pretty.js`(~42 万行、稳定行号、可 `node --check`、grep 友好),~2.5s。`esbuild` 在 `node_modules/.bin`。产物默认落 **共享 repo 根 `refs/claude-code-<ver>/`**(被 `.git/info/exclude` 的 `refs/` 规则忽略、本地共享、跨实验复用,约定 `refs/claude-code-<版本>/`)——proprietary 派生物永不提交。

提取后 grep app.pretty.js 行号即可读;minified 单字符 id 逐 build 变,**锚定字符串字面量/`tengu_*` 事件名/env 名/URL 路径/zod `.literal`**,别信短 id 跨区同义。「env schema 里注册了某 `CLAUDE_*`」≠「有人读它」——下结论前先 grep 它的 accessor 符号、读 accessor body(本仓库一堆 bridge 重定向钮都是 `return;` 死桩)。完整方法与战例见 [claude-remote-3rd/control/reports/06-extraction-method-and-lessons.md] 及 [docs] 路由原则 [[knowledge-routing-docs-vs-memory]]。
