import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, inboxCur, assertAlias } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages, shortRef } from '../scripts/lib/store.mjs'
import { onlineAliases, registryLooksStale } from '../scripts/lib/sessions.mjs'
import { setStatus, listWithStatus } from '../scripts/lib/status.mjs'
import { timeLabel, nowStamp } from '../scripts/lib/timefmt.mjs'
import { broadcastMinInterval } from '../scripts/lib/config.mjs'
import { broadcastWaitSeconds } from '../scripts/lib/ratelimit.mjs'
import { ulid } from '../scripts/lib/ulid.mjs'

// 消息体上限：防止一条巨型消息写入文件并注入到每个收件人的上下文（边界校验）。
const MAX_BODY = 8000
// 状态上限：状态会注入到每个邻居的 list 输出，同属"注入膨胀"面，故也设界（比 body 小，状态是一行任务简述）。
const MAX_STATUS = 2000

export const handlers = {
  async send({ from, to, body, reply_to = null }) {
    if (!from) throw new Error('缺少 from：请填入你在 SessionStart 收到的本会话别名。')
    if (!to) throw new Error('缺少 to：填 "broadcast" 或某邻居别名。')
    assertAlias(from)
    const text = body ?? ''
    if (text.length > MAX_BODY) throw new Error(`消息过长（${text.length}>${MAX_BODY} 字符）；请精简或拆分后再发。`)
    const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
    if (to === 'broadcast') {
      const min = broadcastMinInterval()
      if (min > 0) {
        const wait = broadcastWaitSeconds(listMessages(broadcastDir()), from, Date.now(), min)
        if (wait > 0) throw new Error(`广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。`)
      }
      writeMessage(broadcastDir(), broadcastTmpDir(), row); return `已发送广播（id=${row.id}）。`
    }
    assertAlias(to)
    if (to === from) throw new Error('to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。')
    if (!onlineAliases().some((o) => o.alias === to)) throw new Error(`目标邻居 "${to}" 不在线或不存在；先用 list 查看。`)
    writeMessage(inboxNew(to), inboxTmp(to), row)
    return `已发送给 ${to}（id=${row.id}）。`
  },
  async list() {
    const list = listWithStatus()
    if (list.length === 0) {
      if (registryLooksStale()) return '（在线发现可能已失效：注册表里有会话文件但均无法识别，疑因平台升级改了格式。消息收发不受影响；若持续，请更新 neighbors 插件。）'
      return '当前没有其他在线邻居。'
    }
    const now = Date.now()
    const lines = list.map((x) => {
      const label = timeLabel(x.statusTs, now)
      return `- ${x.alias}：${x.text ?? '（无任务简述）'}${label ? `（${label}）` : ''}`
    })
    return `当前时间 ${nowStamp(now)}。在线邻居：\n${lines.join('\n')}`
  },
  async status({ from, text }) {
    if (!from) throw new Error('缺少 from：请填入本会话别名。')
    assertAlias(from)
    const t = text ?? ''
    if (t.length > MAX_STATUS) throw new Error(`状态过长（${t.length}>${MAX_STATUS} 字符）；请精简为一行任务简述。`)
    setStatus(from, t)
    return `已更新 ${from} 的任务简述。`
  },
  async read({ as = null, channel = 'all', limit = 20 }) {
    if (as) assertAlias(as)
    const out = []
    if (channel === 'all' || channel === 'broadcast') out.push(...listMessages(broadcastDir()))
    if ((channel === 'all' || channel === 'inbox') && as) { out.push(...listMessages(inboxNew(as)), ...listMessages(inboxCur(as))) }
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const n = Number.isInteger(limit) && limit > 0 ? limit : 20
    const recent = out.slice(-n)
    if (recent.length === 0) return '没有消息。'
    const now = Date.now()
    const lines = recent.map((m) => {
      const label = timeLabel(m.ts, now)
      const reply = m.reply_to ? ` ↩#${shortRef(m.reply_to)}` : ''
      const head = `#${shortRef(m.id)} ${m.from}→${m.to === 'broadcast' ? '广播' : m.to}${label ? ` · ${label}` : ''}${reply}`
      return `[${head}] ${m.body}`
    })
    return `当前时间 ${nowStamp(now)}。\n${lines.join('\n')}`
  },
}

// MCP 边界校验：zod 已在 MCP bundle 内，用 .regex() 在协议层就拒掉非法别名（结构化报错，
// 与 handler 里的 assertAlias 路径穿越防御互为纵深）。to 的别名正则同时容纳 "broadcast"。
const aliasField = z.string().regex(/^[a-z0-9-]+$/, '别名仅允许小写字母、数字、连字符')

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
export function buildServer() {
  const server = new McpServer({ name: 'chat', version: '0.2.0' })
  server.registerTool('send',
    { description: '向邻居发送消息（body 上限 8000 字符，过长请精简或拆分）。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。',
      inputSchema: { from: aliasField, to: aliasField, body: z.string(), reply_to: z.string().nullable().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.send(a) }] }))
  server.registerTool('list',
    { description: '列出当前在线的其他邻居、各自正在做什么、以及状态新鲜度（如“5 分钟前”，便于判断状态是否已过时）。', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.list({}) }] }))
  server.registerTool('status',
    { description: '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。',
      inputSchema: { from: aliasField, text: z.string() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.status(a) }] }))
  server.registerTool('read',
    { description: '手动查看广播或你自己信箱的最近消息（不影响自动投递）。as 填你的别名以读取私信。',
      inputSchema: { as: aliasField.optional(), channel: z.enum(['all', 'broadcast', 'inbox']).optional(), limit: z.number().int().positive().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.read(a) }] }))
  return server
}
if (isMain()) {
  await buildServer().connect(new StdioServerTransport())
}
