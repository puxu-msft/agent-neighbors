// channel server 存活标记读写（零依赖：node: 内建 + 本地 paths）。
// channel server operational(已武装监听)时周期刷新此标记;TTL 内视为"channel 在投递",idle-rewake 据此让位。
// 标记仅协调 WAKE 去重——绝不承载内容/游标/commit;死服务器的标记 TTL 内转陈旧 → 钩子自动恢复武装。
// 标记内容承载 channel server 的 deliveryMode()（'channel'|'auto'）：env-agnostic 钩子借此学到当前模式，
// 据以决定是否做内容去重（仅 EXPLICIT 'channel' 模式才抑制重复注入）。mtime 仍是唯一的新鲜度心跳。
import { writeFileSync, statSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { channelLiveFile } from './paths.mjs'

// 标记新鲜窗口（ms）：channel server 的 30s 安全 tick < 此值，保证 operational 期间标记常新。
const TTL_MS = 60_000

// 写/刷新存活标记（best-effort：写失败静默，不影响推送主路径）。内容=mode（mtime 仍是新鲜度心跳）。
export function writeChannelLive(sid, mode = 'auto') {
  try {
    const f = channelLiveFile(sid)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, String(mode))
  } catch { /* noop */ }
}

// 标记是否新鲜（mtime 在 TTL 内）；缺文件/坏 sid → false（保守：让钩子继续武装，绝不误抑制唤醒）。
export function channelLive(sid) {
  try { return (Date.now() - statSync(channelLiveFile(sid)).mtimeMs) < TTL_MS } catch { return false }
}

// 标记新鲜时返回其承载的 mode（content trimmed，如 'channel'|'auto'）；陈旧/缺失/坏 sid → null。
// 钩子据此判 channel 模式：仅 'channel' 才做内容去重，'auto'/null 一律不抑制（保守，绝不丢显示）。
export function channelMode(sid) {
  try {
    const f = channelLiveFile(sid)
    if ((Date.now() - statSync(f).mtimeMs) >= TTL_MS) return null
    return readFileSync(f, 'utf8').trim()
  } catch { return null }
}
