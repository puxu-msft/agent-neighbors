// node: 零依赖 bootstrap 助手——确保运行时依赖就绪（C′ 范式命门）。MCP server 入口（codex-server.mjs）用，防漂移。
// 顶层只 import node: 与 lib/depskey.mjs + mcp/_ensure-deps-core.mjs（皆零第三方），故在依赖尚未安装时
// 加载本模块绝不崩。
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { depsKey, sentinelName } from '../lib/depskey.mjs'
import { ensureDepsInstalled } from './_ensure-deps-core.mjs'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url))) // mcp/ 的上一级 = plugins/codex-subagent
const DATA = process.env.CLAUDE_PLUGIN_DATA

// 依赖是否就绪：无 CLAUDE_PLUGIN_DATA（本地 dev）→ 视为就绪（依赖在仓库 node_modules，createRequire 可解析）；
// 有 DATA（marketplace 运行时）→ 看 ensure-deps 是否已写对应 lockfile 的哨兵。无 lockfile → 不阻塞（降级）。
export function depsReady() {
  if (!DATA) return true
  const key = depsKey(PLUGIN_ROOT)
  if (!key) return true
  return existsSync(join(DATA, sentinelName(key)))
}

// **主动确保**运行时依赖就绪（取代旧的被动 waitForDeps 轮询）。
// 已就绪 → 立即返回 true。缺哨兵 → bootstrap **自己**装（复用 ensure-deps 同一把 pid+TTL 锁；他人正装
// 则等其完成）——不再赌 SessionStart 钩子先赢竞态。返回是否就绪。
//
// 冷装慢路径的诚实边界：若 npm ci > CC 连接预算，本次连接会被掐断、server exit(1)；但 SessionStart 钩子
//（独立进程、更长预算）会把安装跑完写哨兵，故下一次连接 / 会话确定性就绪（最终确定性自愈）。
export async function ensureDepsReady({
  deadlineMs = Number(process.env.CODEX_SUBAGENT_DEPS_WAIT_MS || 28000),
} = {}) {
  if (depsReady()) return true
  const r = await ensureDepsInstalled({ pluginRoot: PLUGIN_ROOT, data: DATA, waitDeadlineMs: deadlineMs })
  if (r === 'skipped') return true // 无 DATA / 无 lockfile：依赖另有来源，放行
  return depsReady() // 'installed' / 'waited' → 哨兵在 → true；'timeout' / 'failed' → false（下次重试）
}
