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

// 心跳新鲜窗口（秒，liveness 类）：beat 在此窗口内 = ENGAGED。默认 30（容长工具调用）；0/非法 → 默认。
export const heartbeatTtl = () => intOption('HEARTBEAT_TTL', 30)

// liveness DEAD 判定宽窗（秒）：跨机 / 无本机 PID 快路径时，按 beat 新鲜度兜底判 DEAD 的上限。
// 须 ≫ heartbeatTtl：beat 超此窗口未刷新且无活 PID → DEAD。默认 1800（分钟级）；0/非法 → 默认。
export const sessionDeadTtl = () => intOption('SESSION_DEAD_TTL', 1800)

// 锁租约：持有者 beat 超此秒数未刷新 → 视同遗弃可回收（beat 自动续约的窗口）。默认 1800（分钟级）。
export const lockHoldTtl = () => intOption('LOCK_HOLD_TTL', 1800)

// lock(wait) 同步 handler 阻塞上限（秒，强制非 0；0/非法 → 默认）。
// 压到 CC 工具调用超时之下（§17：25~50s），超时即返 ❌「可重试」、模型重发 lock(wait)——
// 故此值与 CC 侧上限解耦（决策 4：失败重试覆盖），抢在任何 CC 砍调用前主动收束。
export const lockWaitTimeout = () => intOption('LOCK_WAIT_TIMEOUT', 30)

// 作用域（分类型，非数值）：repo（默认）/ worktree。redis 后端:repo→namespace=repoKey(跨机/跨worktree共享);
// worktree→namespace 追加顶层路径判别子(本地隔离,opt-in)。见 conn.mjs namespaceKeyFor。
export function neighborsScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'worktree' ? 'worktree' : 'repo'
}

// 广播是否触发 idle 唤醒已改为**请求级**（send/reply 的 wake 参数，存于消息 m.wake），不再是插件配置。
// channel-centric A1：投递按 wake 轴互斥分轨（channel 投 wake:true、钩子投 wake:false），**零重叠、无去重层**
// → DELIVERY_MODE 旋钮已删除（不再有「channel 已推则钩子去重」的协调模式）。

// agent/用户面文本语言（部署级全局）：zh 默认；en opt-in。仅此两种（见 messages.mjs 双语机制）。
export function lang() {
  return (process.env.CLAUDE_PLUGIN_OPTION_LANG ?? '').trim().toLowerCase() === 'en' ? 'en' : 'zh'
}
