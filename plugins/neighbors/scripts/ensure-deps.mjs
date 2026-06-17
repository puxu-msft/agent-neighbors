// SessionStart 首位钩子：**预热**运行时依赖（装进 ${CLAUDE_PLUGIN_DATA}/node_modules，C′ 范式）。
//
// 安装逻辑已单点化进 mcp/_ensure-deps-core.mjs（node: 零依赖、pid+TTL 自愈锁 + 哨兵），由本钩子与 MCP
// bootstrap 共用、防漂移。本钩子的角色是**预热**——让常态会话在 MCP server 起来前就把依赖备好、秒启；
// 但正确性不再依赖本钩子赢竞态：即便钩子没跑/没装完，bootstrap 会自己装（见 _bootstrap.mjs:ensureDepsReady）。
//
// node: 零依赖（依赖尚未装，绝不能 import 第三方；_ensure-deps-core 与 lib/depskey 亦零第三方）。
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDepsInstalled } from '../mcp/_ensure-deps-core.mjs'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url))) // scripts/ 的上一级 = plugins/neighbors

// 'failed' = 本进程持锁但安装抛错 → 非零退出（下会话重试）；'timeout' = 等他人装锁超时（罕见冷装/卡死）→
// exit 0 但补一行 stderr 留排障线索（bootstrap 仍会兜底确保）；其余（ready/installed/waited/skipped）静默 exit 0。
const result = await ensureDepsInstalled({ pluginRoot: PLUGIN_ROOT })
if (result === 'timeout') {
  process.stderr.write('[neighbors] ensure-deps 等锁超时（他人正装、本预算内未完成）；预热放弃，由 MCP bootstrap 兜底。\n')
}
process.exit(result === 'failed' ? 1 : 0)
