// node: 零依赖 bootstrap 助手——等运行时依赖就绪（C′）。两个 server 入口共用，防漂移。
// 顶层只 import node: 与 lib/depskey.mjs（亦零第三方），故在依赖尚未安装时加载本模块绝不崩。
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { depsKey, sentinelName } from '../lib/depskey.mjs'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url))) // mcp/ 的上一级 = plugins/neighbors
const DATA = process.env.CLAUDE_PLUGIN_DATA

// 依赖是否就绪：无 CLAUDE_PLUGIN_DATA（本地 dev）→ 视为就绪（依赖在仓库 node_modules，createRequire 可解析）；
// 有 DATA（marketplace 运行时）→ 看 ensure-deps 是否已写对应 lockfile 的哨兵。无 lockfile → 不阻塞（降级）。
export function depsReady() {
  if (!DATA) return true
  const key = depsKey(PLUGIN_ROOT)
  if (!key) return true
  return existsSync(join(DATA, sentinelName(key)))
}

// 轮询直到哨兵出现或超时。CC 给 MCP stdio 连接 30000ms 超时；默认 28000ms 预算留余量。返回是否就绪。
export async function waitForDeps({
  deadlineMs = Number(process.env.NEIGHBORS_DEPS_WAIT_MS || 28000),
  pollMs = 150,
} = {}) {
  const start = Date.now()
  while (!depsReady() && Date.now() - start < deadlineMs) {
    await new Promise((r) => setTimeout(r, pollMs))
  }
  return depsReady()
}
