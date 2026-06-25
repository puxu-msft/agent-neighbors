// loader.js — 被 claude-shim require 的外部 loader(放进发行布局的 claude-resources/ 下,
// 或扁平布局直接放 shim 同目录)。加载同目录的 app.js 并运行,把嵌入虚拟路径
// /$bunfs/root/ 重定向到本目录(提取出的原生件 audio-capture.node / image-processor.node 就在这儿)。
//
// 改这个文件无需重编 claude-shim —— shim 只是「找到并 require 我」。
const fs = require('node:fs')
const path = require('node:path')

const RES = __dirname
const APP = path.join(RES, 'app.js')

// app.js 是 @bun-cjs 函数表达式(尾 `Sfm();})`、靠 trailer 调用、不自调);eval 取出工厂函数再调用。
// 把两个原生件的虚拟路径前缀重定向到本目录,使 require("/$bunfs/root/X.node") 解析到 RES/X.node。
let src = fs.readFileSync(APP, 'utf8').split('/$bunfs/root/').join(RES + '/')
const factory = (0, eval)(src)

// 勿动 process.argv:app 自检 Bun.embeddedFiles 决定 argv 切法(shim 是编译态→app 走 slice(1),
// argv=[shim, ...args] 正确)。
factory(module.exports, require, module, APP, RES)
