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

// idle-watcher：默认开启（公司/并发员工模型——唤醒 idle 会话收消息）；设 0/false/off 显式关闭。
export function idleWatchEnabled() {
  const v = (process.env.CLAUDE_PLUGIN_OPTION_IDLE_WATCH ?? '').trim().toLowerCase()
  return v !== '0' && v !== 'false' && v !== 'off'
}
// watcher 自退出超时（秒）；0=不超时（纯事件驱动，默认）。非 0 时仅作保活脉冲。
export const idleWatchTimeout = () => intOption('IDLE_WATCH_TIMEOUT')

// idle 唤醒方式：hook（asyncRewake 钩子武装，默认）| agent（旧版：提醒 agent 后台武装 watcher）。
export function idleWakeMode() {
  return (process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE ?? '').trim().toLowerCase() === 'agent' ? 'agent' : 'hook'
}

// 心跳新鲜窗口（秒，liveness 类）：beat 在此窗口内 = ENGAGED。默认 30（容长工具调用）；0/非法 → 默认。
export const heartbeatTtl = () => intOption('HEARTBEAT_TTL', 30)

// liveness DEAD 判定宽窗（秒）：跨机 / 无本机 PID 快路径时，按 beat 新鲜度兜底判 DEAD 的上限。
// 须 ≫ heartbeatTtl：beat 超此窗口未刷新且无活 PID → DEAD。默认 1800（分钟级）；0/非法 → 默认。
export const sessionDeadTtl = () => intOption('SESSION_DEAD_TTL', 1800)

// 锁租约：持有者 beat 超此秒数未刷新 → 视同遗弃可回收（beat 自动续约的窗口）。默认 1800（分钟级）。
export const lockHoldTtl = () => intOption('LOCK_HOLD_TTL', 1800)

// liveness 兜底超时（秒，强制非 0；0/非法 → 默认）。
export const lockWaitTimeout = () => intOption('LOCK_WAIT_TIMEOUT', 120)
export const requestDefaultTimeout = () => intOption('REQUEST_DEFAULT_TIMEOUT', 300)
// 每会话并存 transient watcher 上限。
export const maxTransientWatchers = () => intOption('MAX_TRANSIENT_WATCHERS', 4)

// 作用域（分类型，非数值）：repo（默认）/ worktree。redis 后端:repo→namespace=repoKey(跨机/跨worktree共享);
// worktree→namespace 追加顶层路径判别子(本地隔离,opt-in)。见 conn.mjs namespaceKeyFor。
export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'worktree' ? 'worktree' : 'repo'
}

// 广播是否触发 idle 唤醒已改为**请求级**（send/reply 的 wake 参数，存于消息 m.wake），不再是插件配置。
// 投递/唤醒协调：auto(默认)=channel server 在跑(写了存活标记)时 idle-rewake 让位；channel=强制让位；hooks=强制不让位(忽略 channel)。
export function deliveryMode() {
  const v = (process.env.CLAUDE_PLUGIN_OPTION_DELIVERY_MODE ?? '').trim().toLowerCase()
  return v === 'channel' || v === 'hooks' ? v : 'auto'
}

// agent/用户面文本语言（部署级全局）：zh 默认；en opt-in。仅此两种（见 messages.mjs 双语机制）。
export function lang() {
  return (process.env.CLAUDE_PLUGIN_OPTION_LANG ?? '').trim().toLowerCase() === 'en' ? 'en' : 'zh'
}
