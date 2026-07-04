// 第三方依赖解析 shim（运行时依赖范式的命门，node + bun 双 runtime）。
//
// 为什么不能裸 `import '@modelcontextprotocol/sdk/...'`：本插件走 marketplace cache 拷贝，cache 内无
// node_modules；运行时依赖由 SessionStart 的 ensure-deps 装进 ${CLAUDE_PLUGIN_DATA}/node_modules。
// **裸 ESM `import` 不走 NODE_PATH**（实测 node 与 bun 皆 ERR_MODULE_NOT_FOUND）；且 **bun 的
// `createRequire().resolve` 也不认 NODE_PATH**（node 认、bun 不认）——故不能靠 NODE_PATH。
//
// 解法（node + bun 双实测验通）：把 createRequire 锚在 ${CLAUDE_PLUGIN_DATA}（node_modules 实际所在），
// 走**标准 node_modules 树查找**解析依赖（不依赖 NODE_PATH），再以 file:// URL 动态 import（绝对 URL
// 绕过 loader 路径配置）。两 runtime 的标准树查找一致，故双通；对进程启动后才出现的 node_modules 亦命中。
//
// 锚点选择带探测+回落：CLAUDE_PLUGIN_DATA 存在且其下能解析到依赖时锚那里（marketplace 运行时）；
// 否则回落本文件锚点（dev/test，依赖在仓库 node_modules）。探测使 CLAUDE_PLUGIN_DATA 被设为他用
// （如别的插件 data、或本机 shell 继承值）时不误锚。bootstrap 已先等哨兵，故运行时锚点必已就绪。
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const PROBE = '@modelcontextprotocol/sdk/server/mcp.js'
function resolveRequire() {
  const DATA = process.env.CLAUDE_PLUGIN_DATA
  if (DATA) {
    try {
      // 锚点文件名仅用于确定解析基目录（无需真实存在）。
      const r = createRequire(pathToFileURL(join(DATA, 'deps-anchor.js')).href)
      r.resolve(PROBE) // 探测：能解析才用这个锚点
      return r
    } catch { /* PLUGIN_DATA 非本插件依赖根 → 回落 */ }
  }
  return createRequire(import.meta.url)
}
const require = resolveRequire()
const load = async (spec) => import(pathToFileURL(require.resolve(spec)).href)

export const { McpServer } = await load('@modelcontextprotocol/sdk/server/mcp.js')
export const { StdioServerTransport } = await load('@modelcontextprotocol/sdk/server/stdio.js')
export const { z } = await load('zod')
