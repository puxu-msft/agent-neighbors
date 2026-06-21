// 第三方依赖(SDK)经 _deps.mjs 的 createRequire shim 解析(裸 ESM import 不走 NODE_PATH，实测会崩)。
// 本 impl 仅由 bootstrap(channel-server.mjs)在依赖就绪后动态 import，故顶层 import _deps 必成功。
import { McpServer, StdioServerTransport } from './_deps.mjs'
import { exitOnDisconnect } from './_exit-on-disconnect.mjs'
import { formatMessages, broadcastShouldWake } from '../lib/deliver.mjs'
import { getMessageStore, assertBackendReady } from '../lib/storage/index.mjs'
import { resolveAlias } from '../lib/identity.mjs'
import { readChanWatermark, writeChanWatermark } from '../lib/cursor.mjs'
import { readRoomChanWatermark, writeRoomChanWatermark } from '../lib/roomcursor.mjs'
import { channelInstructions } from '../lib/messages.mjs'
import { withKeyLock } from '../lib/storage/mutex.mjs'
import { getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

// channel-server：把同项目邻居发来的新消息实时 PUSH 进本会话上下文（Claude Code <channel> 事件）。
// 仅在 CC 以 --dangerously-load-development-channels 启动时推送才生效；否则服务器仍连，推送被静默丢弃。
// 纯推送泵：不注册任何 MCP 工具（回复邻居走 chat server 的 send）。
//
// channel-centric A1（§3/§4/§7）：channel 投**一切 wake:true**（广播 + 私信）。
//   - 广播：双水位之 chan 水位（cursor.mjs 的 bccur:chan:<sid>，单写者=本进程）。
//   - 私信：maildir per-message claim(expectWake=true) —— 只认 wake:true 私信，按 wake 与钩子互斥分轨。
//   - **逐条 await-resolve 后立即提交**（§4 / HIGH A3）：每条先 await notification() resolve，再提交
//     （广播→推进 chan 水位到该条 _order；私信→claim(true)）；任一条 reject 即停在它之前，
//     水位只推进到首个未 resolve 之前一条（reject 那条下轮重试）——绝不批量推、末尾一次写水位。

// 单条推送：await notification() resolve 即「已投递」。reject（未启用 channel / 传输异常）→ 抛，调用方停在其前。
async function pushOne(server, m) {
  await server.server.notification({
    method: 'notifications/claude/channel',
    params: { content: formatMessages([m]), meta: { from: String(m.from), id: String(m.id) } },
  })
}

// 推送泵：扫广播（chan 水位）+ 信箱(new ∪ cur) + **本会话成员房间集**（每房间 roomcur:chan 水位），
// 按 _order 全序逐条处理一切 wake:true、resolve 后即提交。扫 cur 是必须的：投递钩子可能在本泵运行前把私信
// new→cur；chan 水位/claim 保证不重推。房间集每轮重读（成员变更下一轮生效，§5/§17 F6）。
export async function pump(server, sid, alias) {
  if (!alias) return
  // 经 per-sid 锁串行所有泵运行：pump 在 read(readChanWatermark)→write 间有 await，三处 fire-and-forget
  // 调用可能交错——两次运行读到同一水位、推送同批造成重复注入。锁让同 sid 并发调用排队而非交错。
  return withKeyLock(`pump:${sid}`, async () => {
    const ms = getMessageStore()
    const chan = (await readChanWatermark(sid)).broadcast
    // 收集本轮候选（按 _order 升序），逐条 await-提交。广播带 kind 标记以便提交分流；房间带 rid。
    const items = []
    for (const m of await ms.list({ kind: 'broadcast' })) {
      if (m._order == null) continue
      if (chan === null || m._order > chan) items.push({ m, kind: 'broadcast' })
    }
    for (const m of await ms.list({ kind: 'inbox', sid, box: 'new' })) {
      if (m._order == null || typeof m.id !== 'string' || !m.id) continue
      // 私信无水位、靠 claim 幂等去重：只扫 new（未认领）——wake:true 私信被本泵 claim(true) 后入 cur、不再扫到，
      // 故绝不重推（钩子 claim expectWake=false 不会动 wake:true 私信，cur 中的 wake:true 必是本泵已推过的）。
      if (m.wake && m.from !== alias) items.push({ m, kind: 'inbox' })
    }
    // 房间（B1，§7）：扫本会话成员房间集，每房间投 _order>roomcur:chan 的 wake:true（跳过自己发的）。
    // 每房间独立 chan 水位（roomcur:chan:<sid>:<rid>，本进程单写者）。房间集每轮重读 → 成员变更下一轮生效。
    const roomChan = new Map() // rid → 本会话该房间当前 chan 水位（读一次，逐条提交时推进）
    for (const rid of await ms.memberRooms(sid)) {
      const rc = await readRoomChanWatermark(sid, rid)
      roomChan.set(rid, rc)
      for (const m of await ms.list({ kind: 'room', rid })) {
        if (m._order == null) continue
        if (rc === null || m._order > rc) items.push({ m, kind: 'room', rid })
      }
    }
    items.sort((a, b) => (a.m._order < b.m._order ? -1 : a.m._order > b.m._order ? 1 : 0))
    // 逐条 await-resolve 后立即提交（§4 / HIGH A3）。各类水位只单调推进到「contiguous 已处理」的 max _order：
    //   - wake:true 广播/房间：push resolve 后才推进过它；reject → 停，水位不越过它（下轮重试）。
    //   - wake:false 广播/房间：channel 不投（无 I/O 可 reject），视为已处理 → 水位越过它（hook 水位独立投它）。
    //   - 私信：push resolve 后 claim(expectWake=true)；reject → 停（不 claim、下轮重试）。私信不参与广播/房间水位。
    let chanHigh = chan
    const roomHigh = new Map(roomChan) // rid → 推进中的高水位
    const roomDirty = new Set() // 本轮被推进过、需收尾落盘的房间
    let stopped = false
    for (const { m, kind, rid } of items) {
      if (stopped) break
      if (kind === 'broadcast') {
        if (!broadcastShouldWake(m)) { // wake:false 广播：channel 不投，水位越过（hook 投它）
          if (chanHigh === null || m._order > chanHigh) chanHigh = m._order
          continue
        }
        try { await pushOne(server, m) } catch { stopped = true; break } // reject：停在其前，水位不越过本条
        if (chanHigh === null || m._order > chanHigh) chanHigh = m._order
        await writeChanWatermark(sid, { broadcast: chanHigh }) // 逐条提交：resolve 后即推进水位
      } else if (kind === 'room') {
        const hi = roomHigh.get(rid)
        if (!(m._order != null && m.wake) || m.from === alias) { // wake:false 房间 / 自己发的：channel 不投，水位越过
          if (hi === null || m._order > hi) { roomHigh.set(rid, m._order); roomDirty.add(rid) }
          continue
        }
        try { await pushOne(server, m) } catch { stopped = true; break } // reject：停在其前
        if (hi === null || m._order > hi) roomHigh.set(rid, m._order)
        await writeRoomChanWatermark(sid, rid, roomHigh.get(rid)) // 逐条提交：resolve 后即推进该房间水位
        roomDirty.delete(rid) // 已落盘
      } else { // 私信：push resolve 后 claim(expectWake=true)
        try { await pushOne(server, m) } catch { stopped = true; break } // reject：停（不 claim，下轮重试）
        await ms.claim(sid, m.id, true)
      }
    }
    // 若末尾是被越过的 wake:false 广播/房间（无逐条写），收尾把水位落盘一次（仍单调、仅推进到 contiguous 已处理 max）。
    if (!stopped && chanHigh !== chan) await writeChanWatermark(sid, { broadcast: chanHigh })
    if (!stopped) for (const rid of roomDirty) await writeRoomChanWatermark(sid, rid, roomHigh.get(rid))
  })
}

// channel pump 触发：Redis keyspace 通知（尽力而为）订阅本会话相关键，收到任一事件 → onEvent。
// Redis 单后端下 send 是纯 publish（ZADD/HSET msg:* 键），永不写 FS 目录，故触发改盯 Redis keyspace。
//   - 广播流：`<prefix>msg:broadcast:z`（每条广播 publish ZADD 该 ZSET → keyspace 事件）。
//   - 本会话私信：`<prefix>msg:inbox:<sid>:new:z`（私信 publish 该会话 new ZSET → keyspace 事件）。
//   - **房间流（B1，§17 F6）**：用单 pattern `<prefix>room:*:z` 的 pSubscribe 覆盖一切房间——成员变更无需重订阅
//     （动态成员房间集的「即时可见」由 pump 每轮重读 memberRooms 实现；keyspace 只负责「有房间流变动就 poke」，
//     pump 自会按本会话当前成员集过滤）。比「按成员逐键订阅 + 成员变更重订阅」更简、无重订阅竞态。
// keyspace best-effort（CONFIG SET 可能被托管 Redis 禁；§17 平台3）→ 失败纯靠短轮询兜底（仍正确）。
// 返回 cleanup（unsubscribe + quit 专用 pub/sub 连接），由 exitOnDisconnect 路径调用、勿泄漏。
export async function subscribeKeyspace(sid, onEvent) {
  // pump 关心的键：广播流 + 本会话私信 new 流（精确键）+ 一切房间流（单 pattern）。
  const prefix = redisPrefix()
  const keys = [`${prefix}msg:broadcast:z`]
  if (sid) keys.push(`${prefix}msg:inbox:${sid}:new:z`)
  const roomPattern = `__keyspace@0__:${prefix}room:*:z` // 单 pattern 覆盖一切房间流（§17 F6）
  let sub = null
  try {
    const base = await getRedisClient()
    // best-effort：开启 keyspace 事件通知（'KEA'＝全类全事件）；失败（托管 Redis 禁 CONFIG）则纯靠轮询。
    try { await base.configSet('notify-keyspace-events', 'KEA') } catch { /* 靠轮询兜底 */ }
    // pub/sub 须专用连接：复制并独立连接。
    sub = base.duplicate()
    sub.on('error', () => {}) // 防未捕获 error 事件
    await sub.connect()
    // 订阅每个目标键的 keyspace 事件通道：__keyspace@0__:<key>（db 0，同 WatchPort 范式）。
    for (const key of keys) await sub.subscribe(`__keyspace@0__:${key}`, () => onEvent())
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

export function buildChannelServer() {
  const server = new McpServer(
    { name: 'channel', version: '0.1.0' },
    { capabilities: { experimental: { 'claude/channel': {} } }, instructions: channelInstructions() })
  // 纯推送泵：不注册任何工具。server 仅声明 claude/channel 能力 + instructions；reply 已折叠进 chat 的 send。
  return server
}

// 由 bootstrap(channel-server.mjs)在依赖就绪后调用：连 stdio + 武装监听推送泵。
export async function runChannel() {
  // 启动期 fail-fast：配为 redis 但不可达时打印清晰原因并非零退出（终止 server，避免带病运行/无效调用）。
  try {
    await assertBackendReady()
  } catch (e) {
    process.stderr.write(`[neighbors channel] ${e.message}\n`)
    process.exit(1)
  }
  const sid = process.env.CLAUDE_CODE_SESSION_ID
  if (!sid) process.stderr.write('[neighbors channel] CLAUDE_CODE_SESSION_ID 未注入；推送禁用。\n')
  const server = buildChannelServer()
  // 先 connect 再做别名解析与监听武装（连接不被别名解析阻塞）。
  const transport = new StdioServerTransport()
  await server.connect(transport)
  exitOnDisconnect(transport) // 客户端断开即自退(stdio client-owned；channel 的 keyspace pub/sub/tick 否则会钉住进程)
  const alias = await resolveAlias(sid)
  if (!alias) return // 别名未就绪：服务器保持连接；不武装监听。
  // 把 chan 水位初始化到当前广播 max，避免重放积压（生命周期钩子已负责投递历史消息）。
  // 私信无水位：积压的历史私信由钩子按 wake 分轨投递/claim，channel 只 claim(true) 新到的 wake:true 私信。
  const baseB = await getMessageStore().maxId({ kind: 'broadcast' })
  await writeChanWatermark(sid, { broadcast: baseB })
  // fs.watch 已退役：Redis 单后端下 send 是纯 publish、永不写 FS 目录。改用 Redis keyspace 通知触发。
  // keyspace 事件会突发多次；用 ~50ms 定时器合并为一次 pump。
  let timer = null
  const debouncedPump = () => {
    if (timer) return
    timer = setTimeout(() => { timer = null; pump(server, sid, alias).catch(() => {}) }, 50)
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
  setInterval(() => { pump(server, sid, alias).catch(() => {}) }, 2000).unref?.()
  pump(server, sid, alias).catch(() => {})
}
