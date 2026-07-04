// 依赖哨兵键的单一来源（node: 零依赖，bootstrap 与 ensure-deps 共用，防算法漂移）。
// key = sha256(package-lock.json 内容).slice(0,16)。lockfile 变（升级/改依赖）→ key 变 → 触发重装。
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

// pluginRoot = plugins/codex-subagent 绝对路径（package-lock.json 所在）。读不到锁文件返回 null（调用方据此降级）。
export function depsKey(pluginRoot) {
  try {
    return createHash('sha256').update(readFileSync(join(pluginRoot, 'package-lock.json'))).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

// 哨兵文件名（写在 ${CLAUDE_PLUGIN_DATA} 下）：装好对应 lockfile 依赖后才写。
export function sentinelName(key) {
  return `.deps@${key}`
}
