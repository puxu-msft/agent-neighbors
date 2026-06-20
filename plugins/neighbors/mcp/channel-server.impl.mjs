// 第三方依赖(SDK)经 _deps.mjs 的 createRequire shim 解析(裸 ESM import 不走 NODE_PATH，实测会崩)。
// 本 impl 仅由 bootstrap(channel-server.mjs)在依赖就绪后动态 import，故顶层 import _deps 必成功。
import { McpServer, StdioServerTransport } from './_deps.mjs'
import { exitOnDisconnect } from './_exit-on-disconnect.mjs'
import { mkdirSync, watch as fsWatch } from 'node:fs'
import { broadcastDir, inboxNew } from '../lib/paths.mjs'
import { maxInboxId, formatMessages, broadcastShouldWake } from '../lib/deliver.mjs'
import { getMessageStore, assertBackendReady } from '../lib/storage/index.mjs'
import { resolveAlias } from '../lib/identity.mjs'
import { readChanCursor, writeChanCursor } from '../lib/chancursor.mjs'
import { channelInstructions } from '../lib/messages.mjs'
import { writeChannelLive } from '../lib/channelmark.mjs'
import { deliveryMode } from '../lib/config.mjs'
import { withKeyLock } from '../lib/storage/mutex.mjs'

// channel-server：把同项目邻居发来的新消息实时 PUSH 进本会话上下文（Claude Code <channel> 事件）。
// 仅在 CC 以 --dangerously-load-development-channels 启动时推送才生效；否则服务器仍连，
// 推送被静默丢弃（这是预期，见 channels-reference）。本服务从不 commit 消息——只读 + 推 + 推进 .chan.json 游标。
// 纯推送泵：不注册任何 MCP 工具（回复邻居走 chat server 的 send）。

// 推送泵：扫广播 + 信箱(new ∪ cur)，对 _order 大于各自游标、且非自己发的消息逐条推入 <channel>。
// 扫 cur 是必须的：投递钩子可能在本泵运行前把文件 new→cur；_order 游标保证不重推。
export async function pump(server, sid, alias) {
  if (!alias) return
  // 经 per-sid 锁串行所有泵运行：M2b 后 pump 在 read(readChanCursor)→write(writeChanCursor) 间有 await，
  // 三处 fire-and-forget 调用可能交错——两次运行读到同一游标、推送同批消息造成重复注入。
  // 锁让同 sid 的并发调用排队而非交错；锁实例进程内全局，覆盖三处调用点。
  return withKeyLock(`pump:${sid}`, async () => {
    const cur = await readChanCursor(sid)
    const collected = []
    let maxB = cur.broadcast
    let maxI = cur.inbox
    // 广播：按 cursor.broadcast 比较（_order 令牌；FS 下 ===id，Redis 下 =seq 抗跨机时钟偏移，与 deliver/chancursor 一致）
    for (const m of await getMessageStore().list({ kind: 'broadcast' })) {
      if (m._order == null) continue
      if (maxB === null || m._order > maxB) maxB = m._order // 命门：水位推进与 wake 无关——必须无条件越过 wake=false 广播，否则游标卡死、后续 wake=true 区间错乱
      // 仅推 wake=true 广播（channel 推送=唤醒；wake=false 广播不推不醒，由钩子在会话活动时投递，防惊群）。与 hasUnread 共用 broadcastShouldWake 谓词。
      if ((cur.broadcast === null || m._order > cur.broadcast) && m.from !== alias && broadcastShouldWake(m)) collected.push(m)
    }
    // 信箱(new ∪ cur)：按 cursor.inbox 比较。信箱按本会话 sid 读（§2.1），非别名。
    for (const box of ['new', 'cur']) {
      for (const m of await getMessageStore().list({ kind: 'inbox', sid, box })) {
        if (m._order == null) continue
        if (maxI === null || m._order > maxI) maxI = m._order
        if ((cur.inbox === null || m._order > cur.inbox) && m.from !== alias) collected.push(m)
      }
    }
    collected.sort((a, b) => (a._order < b._order ? -1 : a._order > b._order ? 1 : 0))
    for (const m of collected) {
      // content 即 <channel> 正文（字符串）；meta 键须匹配 /^[A-Za-z0-9_]+$/（否则被静默丢弃）→ 成为 tag 属性。
      server.server.notification({
        method: 'notifications/claude/channel',
        params: { content: formatMessages([m]), meta: { from: String(m.from), id: String(m.id) } },
      }).catch(() => { /* 推送 best-effort：未启用 channel / 传输异常时静默丢弃，不崩溃 */ })
    }
    // 推进游标但原样保留 init 写下的 Base（基线永不变——钩子靠它划分积压 vs 已推送）。
    await writeChanCursor(sid, { broadcast: maxB, inbox: maxI, broadcastBase: cur.broadcastBase, inboxBase: cur.inboxBase })
  })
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
  exitOnDisconnect(transport) // 客户端断开即自退(stdio client-owned；channel 的 fs.watch/tick 否则会钉住进程)
  const alias = await resolveAlias(sid)
  if (!alias) return // 别名未就绪：服务器保持连接；不武装监听。
  // operational(别名已就绪)且非 hooks 模式：写存活标记,令核心插件 idle-rewake 让位(去重内容-less 唤醒)。
  // 仅协调 WAKE——不碰消息文件/游标/commit;标记由下方 30s tick 持续刷新(< 60s TTL),server 死后转陈旧钩子恢复。
  const markChannelLive = deliveryMode() !== 'hooks'
  if (markChannelLive) writeChannelLive(sid, deliveryMode())
  // 把游标初始化到当前 max，避免重放积压（生命周期钩子已负责投递历史消息）。
  // 同时写下 Base 基线（= 此刻 max）——init 写一次，此后泵只推进 cursor、原样保留 Base。
  // 钩子据 Base 划分：_order ≤ Base 为积压（钩子投递）；Base < _order ≤ cursor 为 channel 已推（钩子去重）。
  // 经 MessageStore 端口取广播最大 _order（不再直接扫 broadcastDir——FS 私有，Redis 后端无文件会算错基线）。FS 下 _order===id。
  const baseB = await getMessageStore().maxId({ kind: 'broadcast' })
  const baseI = await maxInboxId(sid)
  await writeChanCursor(sid, { broadcast: baseB, inbox: baseI, broadcastBase: baseB, inboxBase: baseI })
  // fs.watch 会突发多次；用 ~50ms 定时器合并为一次 pump。
  let timer = null
  const debouncedPump = () => {
    if (timer) return
    timer = setTimeout(() => { timer = null; pump(server, sid, alias).catch(() => {}) }, 50)
    timer.unref?.()
  }
  for (const d of [inboxNew(alias), broadcastDir()]) {
    mkdirSync(d, { recursive: true })
    try { fsWatch(d, debouncedPump) } catch { /* 监听不可用时退化为定时兜底 */ }
  }
  // 安全兜底 + 关闭武装与首推之间的 TOCTOU 间隙；顺带刷新存活标记保持新鲜（< 60s TTL）。
  setInterval(() => {
    if (markChannelLive) writeChannelLive(sid, deliveryMode())
    pump(server, sid, alias).catch(() => {})
  }, 30000).unref?.()
  pump(server, sid, alias).catch(() => {})
}
