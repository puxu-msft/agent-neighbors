// 第三方依赖解析 shim（C′ 运行时范式的命门）。
//
// 为什么不能裸 `import '@modelcontextprotocol/sdk/...'`：本插件走 marketplace cache 拷贝，cache 内无
// node_modules；运行时依赖由 SessionStart 的 ensure-deps 装进 ${CLAUDE_PLUGIN_DATA}/node_modules，并经
// .mcp.json 的 NODE_PATH 暴露。但**裸 ESM `import` 不走 NODE_PATH**（实测 ERR_MODULE_NOT_FOUND）——
// NODE_PATH/module.globalPaths 仅对 CJS `require` 生效。
//
// 解法（已用真 SDK + 后建目录实测验通）：用 `createRequire().resolve`（走 NODE_PATH，且对进程启动后才
// 出现的 ${CLAUDE_PLUGIN_DATA}/node_modules 也命中）解析到绝对路径，再以 file:// URL 动态 import
// （绝对 URL 绕过 loader 的路径配置）。本地 dev（无 CLAUDE_PLUGIN_DATA）下，createRequire 从本文件向上
// 解析到仓库 plugins/neighbors/node_modules，同样命中、无需 NODE_PATH。
//
// 本模块仅由 bootstrap（neighbors-server.mjs / channel-server.mjs）在依赖就绪后动态 import，故顶层
// await 解析必成功；其它入口（如测试）在 dev 依赖在位时 import 亦正常。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const load = async (spec) => import(pathToFileURL(require.resolve(spec)).href)

export const { McpServer } = await load('@modelcontextprotocol/sdk/server/mcp.js')
export const { StdioServerTransport } = await load('@modelcontextprotocol/sdk/server/stdio.js')
export const { z } = await load('zod')
