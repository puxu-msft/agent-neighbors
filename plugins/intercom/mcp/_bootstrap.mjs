// node: 零依赖 bootstrap 助手——确保运行时依赖就绪（C′ 范式命门）。MCP server 入口（合并后唯一的 intercom-server.mjs）用，防漂移。
// 顶层只 import node: 与 lib/depskey.mjs + mcp/_ensure-deps-core.mjs（皆零第三方），故在依赖尚未安装时
// 加载本模块绝不崩。
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { depsKey, sentinelName } from '../lib/depskey.mjs'
import { ensureDepsInstalled } from './_ensure-deps-core.mjs'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url))) // mcp/ 的上一级 = plugins/intercom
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
// 自愈保证（不再「死锁到要人手动跑」）：常态（npm cache 热）npm ci 数秒内完成、远在 CC 30000ms 连接预算
// 内，本次启动即就绪。**冷装慢路径的诚实边界**：若 npm ci > 预算（28s），本次连接会被 CC 掐断、本会话两个
// server 都 exit(1)；但 SessionStart 钩子（独立进程、60s 预算，不受单连接约束）会把安装跑完写哨兵，故无需
// 任何人工介入——下一次连接 / 会话**确定性**就绪。即「最终确定性自愈」，非「本会话内必然就绪」（CC 28s
// 连接硬上限我们无法突破；要连冷机首启都瞬时唯有打包零安装，与 C′ 单一真源决策冲突，故不取）。
export async function ensureDepsReady({
  deadlineMs = Number(process.env.INTERCOM_DEPS_WAIT_MS || 28000),
} = {}) {
  if (depsReady()) return true
  const r = await ensureDepsInstalled({ pluginRoot: PLUGIN_ROOT, data: DATA, waitDeadlineMs: deadlineMs })
  if (r === 'skipped') return true // 无 DATA / 无 lockfile：依赖另有来源，放行
  return depsReady() // 'installed' / 'waited' → 哨兵在 → true；'timeout' / 'failed' → false（下次重试）
}
