// channel server 存活标记读写（零依赖：node: 内建 + 本地 paths）。
// channel server operational(已武装监听)时周期刷新此标记;TTL 内视为"channel 在投递",idle-rewake 据此让位。
// 标记仅协调 WAKE 去重——绝不承载内容/游标/commit;死服务器的标记 TTL 内转陈旧 → 钩子自动恢复武装。
import { writeFileSync, statSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { channelLiveFile } from './paths.mjs'

// 标记新鲜窗口（ms）：channel server 的 30s 安全 tick < 此值，保证 operational 期间标记常新。
const TTL_MS = 60_000

// 写/刷新存活标记（best-effort：写失败静默，不影响推送主路径）。
export function writeChannelLive(sid) {
  try {
    const f = channelLiveFile(sid)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, String(Date.now()))
  } catch { /* noop */ }
}

// 标记是否新鲜（mtime 在 TTL 内）；缺文件/坏 sid → false（保守：让钩子继续武装，绝不误抑制唤醒）。
export function channelLive(sid) {
  try { return (Date.now() - statSync(channelLiveFile(sid)).mtimeMs) < TTL_MS } catch { return false }
}
