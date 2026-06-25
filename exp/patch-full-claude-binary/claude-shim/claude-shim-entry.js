// claude-shim-entry.js — claude-shim 的编译入口源码(`bun build --compile` 它得到 claude-shim)。
//
// 极简:只负责按序找到一个 loader 模块并 require 它。真正加载 app.js + 资源重定向的逻辑
// 都在外部 loader.js 里(可改不重编)。
//
// loader 解析顺序:
//   ① process.env.CC_EXT                        — 覆盖,指向任意 loader(相对 cwd 解析)
//   ② <shim 所在目录>/claude-resources/loader.js — 默认发行布局
//   ③ <shim 所在目录>/loader.js                  — 扁平布局回退
// 路径②③相对 shim 二进制自身(process.execPath)解析,故从任意 cwd 调用都能找到自带资源。
const fs = require('node:fs')
const path = require('node:path')

const exeDir = path.dirname(process.execPath)

function pickLoader() {
  const cc = process.env.CC_EXT
  const cands = [
    cc ? path.resolve(cc) : null,
    path.join(exeDir, 'claude-resources', 'loader.js'),
    path.join(exeDir, 'loader.js'),
  ].filter(Boolean)
  for (const c of cands) if (fs.existsSync(c)) return c
  console.error('[claude-shim] no loader found. tried:\n  ' + cands.join('\n  '))
  process.exit(1)
}

require(pickLoader()) // loader 负责加载并运行真正的 app
