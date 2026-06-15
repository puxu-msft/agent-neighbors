// 统一配置（userConfig）。约定：**项目默认信任 AI Agent，所有数值型限制默认 0 = 不限/关闭，均为 opt-in**。
// env 编码/默认导出均未文档化，故所有解析自带防御式兜底（空/非法/负 → 默认）。
function intOption(key, def = 0) {
  const n = parseInt(process.env[`CLAUDE_PLUGIN_OPTION_${key}`] ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : def
}

// 无用户介入时 Stop 连续自动续跑上限；0=不限。
export const continuationCap = () => intOption('CONTINUATION_CAP')
// 同一会话两次广播的最小间隔（秒）；0=不限。
export const broadcastMinInterval = () => intOption('BROADCAST_MIN_INTERVAL')
// 单条消息 body 字符上限；0=不限（默认，信任）。
export const messageMaxChars = () => intOption('MESSAGE_MAX_CHARS')
// 状态 text 字符上限；0=不限（默认，信任）。
export const statusMaxChars = () => intOption('STATUS_MAX_CHARS')

// 作用域（分类型，非数值）：repo / worktree（默认）。
export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'repo' ? 'repo' : 'worktree'
}
