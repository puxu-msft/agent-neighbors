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

// 存活单一窗口（秒，liveness 类）：beat 在此窗口内 = 在线（ONLINE），否则离线（DEAD）。
// 合并 server 每 15s 一拍、且**仅在 channel(server→client stdout)经 server.ping() 证明健康时才 beat**（见
// channelPingTimeoutMs / startBeatLoop），故 beat 陈旧 ⟺ server 死 **或 channel wedged**，无「空闲所以 beat 稀疏」，单一阈值即可。
// 默认 45（＝3 个 15s beat 的容差，亦即需 ~3 连续 ping 失败才翻 DEAD）；强制非 0；0/非法 → 默认。取代旧
// HEARTBEAT_TTL+SESSION_DEAD_TTL 双阈值与 LOCK_HOLD_TTL（锁回收随存活窗口：server 死或 channel 持续推不动 → 离线 → 回收）。
export const livenessTtl = () => intOption('LIVENESS_TTL', 45)

// 每拍 channel 健康探针（server.ping()）的超时预算（毫秒，liveness 类）。beat 前先 ping 本会话自己的 CC：
// 通(idle CC 实测 ~2ms 应答)→ channel 健康 → 打 beat；超时/断连 → 跳过该拍。默认 5000ms：远超正常 RTT，
// 给「合法大推送占管道 / CC 偶发繁忙」留头，且 « 15s beat 间隔（无 tick 堆积）；单次失败由上面 45s/3-beat 窗口吸收。
// 背压下 SDK request 在此超时准时 reject（timer 在 transport.send 之前 armed，dist/esm/shared/protocol.js）。
// **注**：intOption 的 >0 守卫使 `=0`/负值静默回落 5000；测试要小超时须传小正整数（如 300）或显式 timeoutMs 实参。
export const channelPingTimeoutMs = () => intOption('CHANNEL_PING_TIMEOUT_MS', 5000)

// 锁绝对最长持有时长（秒，liveness 类钝器）：持锁超此时长即强制可回收，**与持有者存活解耦**
// （不论 ONLINE/DEAD）。**默认 0 = 不限（关闭，opt-in）**；0/非法 → 默认。
// 动机：合并 server 进程活着但 Claude 主循环卡死/被遗弃时，beat 永新鲜 → ONLINE → 其锁经 livenessTtl
// 永不回收（默认 ttl_s=0），是唯一能造成永久死锁的窟窿（「进程活≠循环推进」天花板，详见 ARCHITECTURE §10.1）。
// 此全局上限作止血网。缺 busy/idle 信号 → 分不清「卡死」与「在干活的慢持有者」，故须设得宽松
// （远大于一次正常持锁时长）。per-lock ttl_s 仍可单独更短地覆盖（两者都是绝对时长，谁先到谁先触发回收）。
export const lockMaxHoldTtl = () => intOption('LOCK_MAX_HOLD_TTL', 0)

// lock(wait) 同步 handler 阻塞上限（秒）。**默认 0 = 无自定超时**：同步阻塞至获取/交接或被 CC 取消
// （超时/中断都发 notifications/cancelled → abort 我们接的 signal → finally 退订，零孤儿；POC 实证见
// exp/mcp-forced-wait/FINDINGS.md §六）。上限交给 CC 的 MCP 调用超时（默认 ≈27.78h、可调）。
// 设 >0 则恢复自定上限（waitForChange 的 timeoutMs；到点返 ❌「可重试」）。
export const lockWaitTimeout = () => intOption('LOCK_WAIT_TIMEOUT', 0)

// 房间消息 GC（B1，§11）。两个保护轴 + 一个封顶：
//  ① 绝对保留期下限（秒）：室消息无条件保留至少此久，给晚加入者确定的 query 补课窗口
//     （把「补课历史可达」与「水位 GC」解耦，否则 join 基线=max 被读作「已越过=可清」→ 补课补空）。默认 7 天。
//  ② 硬上限（秒）：超此龄无条件清（牺牲极端落后成员可达性换封顶，防一个长期空闲的活成员卡死永不 GC）。默认 30 天。
// 一条可清 ⟺ (过①下限 ∧ 被所有活成员相关水位越过) ∨ 过②硬上限。
export const roomRetentionFloorMs = () => intOption('ROOM_RETENTION_FLOOR_S', 7 * 24 * 60 * 60) * 1000
export const roomHardCapMs = () => intOption('ROOM_HARD_CAP_S', 30 * 24 * 60 * 60) * 1000

// 作用域（分类型，非数值）：repo（默认）/ worktree。redis 后端:repo→namespace=repoKey(跨机/跨worktree共享);
// worktree→namespace 追加顶层路径判别子(本地隔离,opt-in)。见 conn.mjs namespaceKeyFor。
export function intercomScope() {
  return (process.env.CLAUDE_PLUGIN_OPTION_SCOPE ?? '').trim().toLowerCase() === 'worktree' ? 'worktree' : 'repo'
}

// 广播是否触发 idle 唤醒已改为**请求级**（send/reply 的 wake 参数，存于消息 m.wake），不再是插件配置。
// 投递游标统一：channel 与钩子共享 scanPending 投递两类 wake、按 per-message 原子 CAS 认领去重（claim-then-emit）；
// wake 只决定唤醒、不路由 → DELIVERY_MODE 旋钮已删除（不再有「channel 已推则钩子去重」的协调模式）。

// agent/用户面文本语言（部署级全局）：zh 默认；en opt-in。仅此两种（见 messages.mjs 双语机制）。
export function lang() {
  return (process.env.CLAUDE_PLUGIN_OPTION_LANG ?? '').trim().toLowerCase() === 'en' ? 'en' : 'zh'
}
