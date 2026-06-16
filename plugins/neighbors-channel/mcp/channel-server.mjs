import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { realpathSync, mkdirSync, watch as fsWatch } from 'node:fs'
import { broadcastDir, inboxNew } from '../../../common/lib/paths.mjs'
import { maxInboxId, formatMessages, broadcastShouldWake } from '../../../common/lib/deliver.mjs'
import { getMessageStore } from '../../../common/lib/storage/index.mjs'
import { aliasForSession } from '../../../common/lib/identity.mjs'
import { readChanCursor, writeChanCursor } from '../../../common/lib/chancursor.mjs'
import { sendMessage } from '../../../common/lib/send-core.mjs'
import { writeChannelLive } from '../../../common/lib/channelmark.mjs'
import { deliveryMode } from '../../../common/lib/config.mjs'
import { withKeyLock } from '../../../common/lib/storage/mutex.mjs'

// channel-server：把同项目邻居发来的新消息实时 PUSH 进本会话上下文（Claude Code <channel> 事件）。
// 仅在 CC 以 --dangerously-load-development-channels 启动时推送才生效；否则服务器仍连、reply 仍可用，
// 推送被静默丢弃（这是预期，见 channels-reference）。本服务从不 commit 消息——只读 + 推 + 推进 .chan.json 游标。
const INSTRUCTIONS = '本服务把同项目其他会话（邻居）发给你的新消息实时推入上下文（<channel source="channel"> 事件）。需要回复某邻居时用 reply 工具（to=邻居别名或 "broadcast"，body=内容）；只在确需行动/回应时回复，避免无意义往返。消息来自同仓库可信邻居。'

const aliasField = z.string().regex(/^[a-z0-9-]+$/, '别名仅允许小写字母、数字、连字符')

// 别名启动竞态：.self/<sid>.json 由 SessionStart 钩子写，MCP server 启动时可能尚未就绪。
// 轮询至非空或预算耗尽（默认 ~10s）；reply 也复用它做懒解析。
async function resolveAlias(sid, { tries = 40, gapMs = 250 } = {}) {
  if (!sid) return null
  for (let i = 0; i < tries; i++) {
    const a = await aliasForSession(sid)
    if (a) return a
    await new Promise((r) => setTimeout(r, gapMs))
  }
  return null
}
// reply 懒解析预算：默认同启动（40×250ms）；可经 env 缩短（仅供测试，免等满 10s）。
function replyResolveBudget() {
  const tries = Number(process.env.NEIGHBORS_CHAN_ALIAS_TRIES)
  const gapMs = Number(process.env.NEIGHBORS_CHAN_ALIAS_GAP_MS)
  return {
    tries: Number.isInteger(tries) && tries > 0 ? tries : 40,
    gapMs: Number.isInteger(gapMs) && gapMs >= 0 ? gapMs : 250,
  }
}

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
    // 信箱(new ∪ cur)：按 cursor.inbox 比较
    for (const box of ['new', 'cur']) {
      for (const m of await getMessageStore().list({ kind: 'inbox', alias, box })) {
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
    { capabilities: { experimental: { 'claude/channel': {} } }, instructions: INSTRUCTIONS })
  // reply：回复邻居。别名由服务器从 sid 解析后注入（绝不信任模型给的 from），复用 send-core.sendMessage。
  server.registerTool('reply',
    { description: '回复邻居消息。to 填邻居别名或 "broadcast"；body 内容；可选 reply_to 填被回消息的 #编号。你的别名由服务器自动注入。广播默认不唤醒 idle 会话（防惊群）；确需唤醒设 wake=true。',
      inputSchema: { to: aliasField, body: z.string(), reply_to: z.string().nullable().optional(), wake: z.boolean().optional() } },
    async ({ to, body, reply_to, wake }) => {
      const sid = process.env.CLAUDE_CODE_SESSION_ID
      const from = await resolveAlias(sid, replyResolveBudget())
      if (!from) throw new Error('本会话别名尚未就绪，请稍后重试。')
      return { content: [{ type: 'text', text: await sendMessage({ from, to, body, reply_to: reply_to ?? null, wake }) }] }
    })
  return server
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}

async function main() {
  const sid = process.env.CLAUDE_CODE_SESSION_ID
  if (!sid) process.stderr.write('[neighbors-channel] CLAUDE_CODE_SESSION_ID 未注入；推送禁用（reply 仍可用）。\n')
  const server = buildChannelServer()
  // 先 connect：reply 立即可用，不被别名解析阻塞。
  await server.connect(new StdioServerTransport())
  const alias = await resolveAlias(sid)
  if (!alias) return // 别名未就绪：服务器保持连接，reply 懒解析；不武装监听。
  // operational(别名已就绪)且非 hooks 模式：写存活标记,令核心插件 idle-rewake 让位(去重内容-less 唤醒)。
  // 仅协调 WAKE——不碰消息文件/游标/commit;标记由下方 30s tick 持续刷新(< 60s TTL),server 死后转陈旧钩子恢复。
  const markChannelLive = deliveryMode() !== 'hooks'
  if (markChannelLive) writeChannelLive(sid, deliveryMode())
  // 把游标初始化到当前 max，避免重放积压（生命周期钩子已负责投递历史消息）。
  // 同时写下 Base 基线（= 此刻 max）——init 写一次，此后泵只推进 cursor、原样保留 Base。
  // 钩子据 Base 划分：_order ≤ Base 为积压（钩子投递）；Base < _order ≤ cursor 为 channel 已推（钩子去重）。
  // 经 MessageStore 端口取广播最大 _order（不再直接扫 broadcastDir——FS 私有，Redis 后端无文件会算错基线）。FS 下 _order===id。
  const baseB = await getMessageStore().maxId({ kind: 'broadcast' })
  const baseI = await maxInboxId(alias)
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

if (isMain()) {
  await main()
}
