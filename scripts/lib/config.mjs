// 防御式解析 userConfig（env 编码/默认导出均未文档化，故自带兜底）。
export function continuationCap() {
  const n = parseInt(process.env.CLAUDE_PLUGIN_OPTION_CONTINUATION_CAP ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : 0 // 0/空/非法/负 → 0=不限
}

export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'repo' ? 'repo' : 'worktree'
}

// 广播最小间隔（秒）。0/空/非法/负 → 0 = 不限（默认，保持现行为）。
export function broadcastMinInterval() {
  const n = parseInt(process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}
