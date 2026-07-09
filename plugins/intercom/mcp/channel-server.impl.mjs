// 第三方依赖(SDK)经 _deps.mjs 的 createRequire shim 解析(裸 ESM import 不走 NODE_PATH，实测会崩)。
// 本模块仅由 intercom-server.impl.mjs（统一 server 的 runStdio）在依赖就绪后动态 import，故顶层 import 必成功。
import { z } from './_deps.mjs'
import { formatMessages, scanPending } from '../lib/deliver.mjs'
import { selfProbeReady } from '../lib/messages.mjs'
import { readSelfProbe } from '../lib/selfprobe.mjs'
import { getMessageStore, getRoomStore } from '../lib/storage/index.mjs'
import { withKeyLock } from '../lib/storage/mutex.mjs'
import { getRedisClient, getKeyspaceSubscriber, redisPrefix, keyspaceChannelPrefix } from '../lib/storage/redis/conn.mjs'
import { channelPingTimeoutMs } from '../lib/config.mjs'

// channel 推送泵引擎：把同项目同伴发来的新消息实时 PUSH 进本会话上下文（Claude Code <channel> 事件）。
// 合并后 chat 与 channel 同属一个 MCP server（统一进程：工具 + 推送泵 + beat 同源存活）——本模块只导出
// 泵逻辑（pump/subscribeKeyspace）+ armChannelPump（由 runStdio 在连接后武装），不再自建/连接独立 server。
// 仅在 CC 以 --dangerously-load-development-channels 启动时推送才生效；否则服务器仍连，推送被静默丢弃。
//
// 投递游标统一（§3/§7）+ B2：channel 与 hook **共享 scanPending 抓取**，wake 只决定唤醒、不再路由：
//   channel 本轮**有可投 wake:true** 才投——并捎带本批一切 wake:false 积压（piggyback）；全 wake:false → no-op（留给钩子）。
//   - 房间（含项目室 __project__/广播）：per-(sid,rid) **单游标** room:cur:<sid>:<rid>（advanceWatermark 原子 CAS，
//     channel 与 hook 共写、不回退）。B2 后**无独立 broadcast 专路**——__project__ 是本会话成员房间集里被扫的一员。
//   - 私信：maildir per-message claim（new→cur，单胜出原子 CAS）——claim-then-emit：抢到才投，跨进程绝不重复。
//   - **claim-then-emit**（§4 / §8）：每条**先原子 CAS 认领**（房间 advanceWatermark / 私信 claim，返回赢/输）、**抢到才 await pushOne**；
//     CAS 输（另一面已认领）→ 跳过。任一条 pushOne reject 即停在它之前——该条已认领却未投出 → **丢失**（at-most-once；reject 罕见≈断连）。

// 单条推送：`server.server.notification()` 把通知**写进 stdout 即 resolve**——不等 CC 确认/渲染（SDK protocol.js：
// assertNotificationCapability 过后走 transport.send，stdio 写完即 resolve）。故 **CC 未启用 channel（未打补丁）时
// 通知照写、CC 收到后静默丢弃，调用方这里仍 resolve、不 reject**。**仅真·传输故障**（stdout 管道断＝CC 断连，
// 此时 exitOnDisconnect 正让 server 退出）才 reject → 抛，调用方停在其前。即 reject 罕见、≈断连终态。
async function pushOne(server, m) {
  await server.server.notification({
    method: 'notifications/claude/channel',
    params: { content: formatMessages([m]), meta: { from: String(m.from), id: String(m.id) } },
  })
}

// channel 自检探针发射（spec §5.2）：朝自己的 client 发一条纯正向"实时接收就绪"通知。
// 纯 server→client 通知——不经消息流/游标/claim、不落任何 store（不污染 query/list 未读）。
// best-effort：reject（≈断连）由调用方吞。CC 未启用 channel 时通知照写、静默丢弃（只有模型看得到落地）。
export async function pushSelfProbe(server) {
  await server.server.notification({
    method: 'notifications/claude/channel',
    params: { content: selfProbeReady(), meta: { from: 'intercom', id: 'channel-ready' } },
  })
}

// 去重探测器（spec §5.3）：返回带进程内 lastProbeTs 的 check()。arm-read 与 2s 轮询都调它——
// 仅当标记 ts 比上次处理的更大才发（防 arm-read 与轮询双发）。抽出便于测（注入 fake server + 直接驱动标记）。
// 跨进程无需 CAS：一会话一 server 进程（记忆 subagent-shares-session-mcp-server），去重是纯进程内比较。
export function makeSelfProbeChecker(server, sid) {
  let lastProbeTs = 0
  return async function check() {
    const ts = await readSelfProbe(sid)
    if (ts != null && ts > lastProbeTs) {
      lastProbeTs = ts
      try { await pushSelfProbe(server) } catch { /* best-effort≈断连；不崩泵 */ }
    }
  }
}

// channel 健康探针：server→client `ping` 请求，证「stdout 管道在排空、CC 传输层在读 = 推送送得到」。
// 与 pushOne 走**同一条** server-stdout→CC-stdin 管道：通则推送也通；CC 停读致背压 → ping 在 timeoutMs 准时
// reject（-32001；SDK 的 timeout timer 在 transport.send 之前 armed，dist/esm/shared/protocol.js）→ false。
// 实测（exp/channel-liveness）：真实 CC 即便 idle 也 ~2ms 应答；故这是 idle 不误判的精确「channel 是否健康」判据。
// **精度**：证传输层可达/可排空，**不证** CC 已启用 channel 补丁、会渲染/据此行动（那是「能动手」轴，ping 不覆盖）。
// 用 _deps 的真 zod schema（非手搓 shim：SDK 经 safeParse(resultSchema,…) 自由函数按 z3/z4 分派校验，ping 应答恒 {}）。
const PING_OK = z.object({}).passthrough()
export async function channelHealthy(server, timeoutMs = channelPingTimeoutMs()) {
  try {
    await server.server.request({ method: 'ping' }, PING_OK, { timeout: timeoutMs })
    return true
  } catch {
    return false // 超时(-32001) / Not connected / 任何错 → 视为不健康（保守跳过本拍 beat）
  }
}

// 推送泵：经 scanPending 抓取本会话**一切待告知**（私信 new + 成员房间集含项目室 __project__=广播，两类 wake），
// 应用**唤醒门**后按 _order 全序逐条 **claim-then-emit**（先 CAS 认领、抢到才投）。投递游标统一（§3/§7）：channel 与 hook
// 共享 scanPending，房间用 per-(sid,rid) **单游标**（advanceWatermark 原子 CAS：单调 max + 返回赢/输，驱动跨进程去重）。
// 唤醒门（核心）：仅本轮**有可投的 wake:true** 才投递——并捎带本批一切 wake:false 积压（piggyback）；
//   全 wake:false → no-op（不投/不认领），裸 wake:false 不唤醒空闲 agent、留给钩子补课。
// H2（self-skip sid 化，§17）：自跳过/越过按 `m.from_sid === sid`（会话稳定身份，别名可回收复用故不按展示名）。
// **只认 sid**：投递全程 sid-based，不依赖 alias（alias 仅展示用）；故不再有「无别名直接返回」的门。
export async function pump(server, sid) {
  if (!sid) return
  // 经 per-sid 进程内锁串行同进程内的并发泵运行（fire-and-forget 多次触发去抖后仍可能交错）。
  // **跨进程**（pump 与 hook 钩子进程）去重不靠锁——靠每条一次原子 CAS 认领（advanceWatermark/claim 返回赢/输）。
  return withKeyLock(`pump:${sid}`, async () => {
    const ms = getMessageStore()
    const rs = getRoomStore()
    const { items } = await scanPending(sid) // 共享抓取：{ m, rid|null, skip(自发), residue(私信残留) }，按 _order 升序
    // 唤醒门：本轮有可投的 wake:true（非自、非残留）才投；否则 no-op（留给钩子）。
    if (!items.some((it) => it.m.wake && !it.skip && !it.residue)) return
    // **claim-then-emit**（§8）：每条先原子 CAS 认领（房间 advanceWatermark / 私信 claim），**抢到才 pushOne**；
    //   CAS 输（另一面已认领）→ 跳过、不投（跨进程去重）。任一条 pushOne reject 即停在其前——
    //   该条**已认领却未投出 → 丢失**（at-most-once；reject 罕见≈断连终态，§8 决策选「绝不重」优于「绝不丢」）。
    let stopped = false
    for (const it of items) {
      if (stopped) break
      if (it.rid !== null) { // 房间
        if (it.skip) { await rs.advanceWatermark(sid, it.rid, it.m._order); continue } // 自发：不投，越过游标
        if (!(await rs.advanceWatermark(sid, it.rid, it.m._order))) continue // CAS 输：另一面已认领 → 跳过
        try { await pushOne(server, it.m) } catch { stopped = true; break } // 抢到才投；reject→停（这条已认领、丢）
      } else { // 私信
        if (it.residue) continue // 崩溃残留：不投（钩子自愈 claim），pump 不动
        if (!(await ms.claim(sid, it.m.id, !!it.m.wake))) continue // CAS 输（另一面已 claim）→ 跳过
        try { await pushOne(server, it.m) } catch { stopped = true; break } // 抢到才投；reject→停（这条已 claim、丢）
      }
    }
  })
}

// channel pump 触发：Redis keyspace 通知（尽力而为）订阅本会话相关键，收到任一事件 → onEvent。
// Redis 单后端下 send 是纯 publish（ZADD/HSET msg:*/room:* 键），永不写 FS 目录，故触发改盯 Redis keyspace。
//   - 本会话私信：`<prefix>msg:inbox:<sid>:new:z`（私信 publish 该会话 new ZSET → keyspace 事件）。
//   - **房间流（B1/B2，§17 F6）**：用单 pattern `<prefix>room:*:z` 的 pSubscribe 覆盖一切房间（含项目室
//     __project__=广播）——成员变更无需重订阅（动态成员房间集的「即时可见」由 pump 每轮重读 memberRooms 实现；
//     keyspace 只负责「有房间流变动就 poke」，pump 自会按本会话当前成员集过滤）。B2 后广播流即 `room:__project__:z`，
//     被该单 pattern 自然覆盖，无需独立 msg:broadcast 键订阅。
// keyspace best-effort（CONFIG SET 可能被托管 Redis 禁；§17 平台3）→ 失败纯靠短轮询兜底（仍正确）。
// 返回 cleanup（unsubscribe + quit 专用 pub/sub 连接），由 exitOnDisconnect 路径调用、勿泄漏。
export async function subscribeKeyspace(sid, onEvent) {
  // pump 关心的键：本会话私信 new 流（精确键）+ 一切房间流（单 pattern，含项目室 __project__=广播）。
  const prefix = redisPrefix()
  const keys = []
  if (sid) keys.push(`${prefix}msg:inbox:${sid}:new:z`)
  const roomPattern = `${keyspaceChannelPrefix()}${prefix}room:*:z` // 单 pattern 覆盖一切房间流（含项目室；§17 F6）
  let sub = null
  try {
    const base = await getRedisClient()
    // best-effort：开启 keyspace 事件通知（'KEA'＝全类全事件）；失败（托管 Redis 禁 CONFIG）则纯靠轮询。
    try { await base.configSet('notify-keyspace-events', 'KEA') } catch { /* 靠轮询兜底 */ }
    // pub/sub 须专用连接，且须支持 pattern 订阅(roomPattern)：keyspace 订阅恒用 @redis/client
    // (经 getKeyspaceSubscriber)——Bun 原生 pub/sub 不支持 pSubscribe。命令路径(base)在 bun 上仍走
    // Bun-native shim;仅此 pub/sub 连接一次性加载 @redis/client(server 侧、长寿命可忽略)。
    sub = await getKeyspaceSubscriber()
    sub.on('error', () => {}) // 防未捕获 error 事件
    await sub.connect()
    // 订阅每个目标键的 keyspace 事件通道：__keyspace@<db>__:<key>（db 由 URL 解析，同 WatchPort 范式）。
    for (const key of keys) await sub.subscribe(`${keyspaceChannelPrefix()}${key}`, () => onEvent())
    // 房间流用 pattern 订阅（一切房间，成员变更不重订阅）。
    await sub.pSubscribe(roomPattern, () => onEvent())
  } catch {
    // 订阅链路任何失败 → 丢弃 pub/sub，纯靠短轮询兜底（仍满足正确性）。
    if (sub) { try { await sub.quit() } catch { /* noop */ } sub = null }
  }
  return async () => {
    if (!sub) return
    const s = sub
    sub = null
    // 直接 quit 关闭连接即可（OS/Redis 回收订阅）；不显式 unsubscribe/pUnsubscribe——node-redis v4 RESP2 下
    // 同连接混用 channel 订阅 + pattern 订阅时，无参 unsubscribe() 会与 pattern 订阅态相互死锁、永不 resolve。
    try { await s.quit() } catch { /* noop */ }
  }
}

// 由统一 server 的 runStdio（intercom-server.impl.mjs）在 connect 之后调用：武装 channel 推送泵。
// 不自建/连接 server、不挂 exitOnDisconnect、不做 assertBackendReady——这些已由 chat 的 runStdio 统一负责。
// server = 已连接的统一 MCP server（其 server.server.notification 用于推送）；sid = 本会话 sid。
// **只认 sid（不解析/不依赖 alias）**：投递全程 sid-based（信箱 sid-keyed、self-skip 按 from_sid、游标 per-sid），alias 仅
// 展示用、投递不碰它。故武装**不**等别名就绪——否则启动竞态（alias 还没被 SessionStart 钩子认领）会让这一次性武装早退、
// 整会话无泵；且会把 channel 存活耦合到 alias 状态（对 alias 接管不利）。sid 进程注入、一进程一身份、永不复用，足够武装。
export async function armChannelPump(server, sid) {
  if (!sid) { process.stderr.write('[intercom] CLAUDE_CODE_SESSION_ID 未注入；channel 推送禁用。\n'); return }
  // B2：无独立广播水位基线——项目室 __project__ 的单游标基线由 SessionStart auto-join（joinProjectRoom）建立
  // （join 基线=加入瞬间 max，不回放）。武装不再重置任何游标：room 单游标由 pump 逐条 CAS 认领推进；
  // 私信无游标（靠 maildir claim 去重——channel 与钩子皆按消息自身 wake claim、CAS 单胜出，wake 不分轨）。
  // fs.watch 已退役：Redis 单后端下 send 是纯 publish、永不写 FS 目录。改用 Redis keyspace 通知触发。
  // keyspace 事件会突发多次；用 ~50ms 定时器合并为一次 pump。
  let timer = null
  const debouncedPump = () => {
    if (timer) return
    timer = setTimeout(() => { timer = null; pump(server, sid).catch(() => {}) }, 50)
    timer.unref?.()
  }
  // Redis keyspace 订阅（尽力而为）：新广播/新私信 publish → keyspace 事件 → debouncedPump。
  // 失败（托管 Redis 禁 CONFIG）则纯靠下方短轮询兜底。专用 pub/sub 连接在退出时清理（勿泄漏）。
  const unsubscribeKeyspace = await subscribeKeyspace(sid, debouncedPump)
  // 进程退出（exitOnDisconnect 在客户端断开时 process.exit(0)）会让 OS 回收 socket，故连接不泄漏；
  // 这里再挂 best-effort 优雅退订，覆盖非 process.exit 的 SIGTERM/SIGINT 路径。
  const cleanup = () => { unsubscribeKeyspace().catch(() => {}) }
  process.once('SIGTERM', cleanup)
  process.once('SIGINT', cleanup)
  // 短轮询兜底（~2s）：keyspace best-effort、不可靠（§17 平台3 托管 Redis 可能禁通知），
  // 轮询是正确性兜底，并兜住「武装与首推之间的 TOCTOU 间隙」。
  // 2s 轮询同时驱动 pump 与探针 check（探针 poll-only：keyspace 非必需，轮询保正确性、覆盖 /clear 同进程重探）。
  const selfProbeCheck = makeSelfProbeChecker(server, sid)
  setInterval(() => {
    pump(server, sid).catch(() => {})
    selfProbeCheck().catch(() => {})
  }, 2000).unref?.()
  pump(server, sid).catch(() => {})
  selfProbeCheck().catch(() => {}) // arm-read：startup 立即探一次（不依赖 keyspace）
}
