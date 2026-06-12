import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { ensureDirs, ensureInbox, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, inboxCur, assertAlias } from '../scripts/lib/paths.mjs'
import { writeMessage, listMessages } from '../scripts/lib/store.mjs'
import { onlineAliases } from '../scripts/lib/sessions.mjs'
import { setStatus, listWithStatus } from '../scripts/lib/status.mjs'
import { ulid } from '../scripts/lib/ulid.mjs'

export const handlers = {
  async neighbors_send({ from, to, body, reply_to = null }) {
    ensureDirs()
    if (!from) throw new Error('缺少 from：请填入你在 SessionStart 收到的本会话别名。')
    if (!to) throw new Error('缺少 to：填 "broadcast" 或某邻居别名。')
    assertAlias(from)
    const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: body ?? '', reply_to }
    if (to === 'broadcast') { writeMessage(broadcastDir(), broadcastTmpDir(), row); return `已发送广播（id=${row.id}）。` }
    assertAlias(to)
    if (!onlineAliases().some((o) => o.alias === to)) throw new Error(`目标邻居 "${to}" 不在线或不存在；先用 neighbors_list 查看。`)
    ensureInbox(to)
    writeMessage(inboxNew(to), inboxTmp(to), row)
    return `已发送给 ${to}（id=${row.id}）。`
  },
  async neighbors_list() {
    ensureDirs()
    const list = listWithStatus()
    if (list.length === 0) return '当前没有其他在线邻居。'
    return list.map((x) => `- ${x.alias}：${x.text ?? '（无任务简述）'}`).join('\n')
  },
  async neighbors_status({ from, text }) {
    ensureDirs()
    if (!from) throw new Error('缺少 from：请填入本会话别名。')
    assertAlias(from)
    setStatus(from, text ?? '')
    return `已更新 ${from} 的任务简述。`
  },
  async neighbors_read({ as = null, channel = 'all', limit = 20 }) {
    ensureDirs()
    if (as) assertAlias(as)
    const out = []
    if (channel === 'all' || channel === 'broadcast') out.push(...listMessages(broadcastDir()))
    if ((channel === 'all' || channel === 'inbox') && as) { ensureInbox(as); out.push(...listMessages(inboxNew(as)), ...listMessages(inboxCur(as))) }
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const n = Number.isInteger(limit) && limit > 0 ? limit : 20
    const recent = out.slice(-n)
    if (recent.length === 0) return '没有消息。'
    return recent.map((m) => `[${m.from}→${m.to === 'broadcast' ? '广播' : m.to}] ${m.body}`).join('\n')
  },
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
export function buildServer() {
  const server = new McpServer({ name: 'neighbors', version: '0.1.0' })
  server.registerTool('neighbors_send',
    { description: '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。',
      inputSchema: { from: z.string(), to: z.string(), body: z.string(), reply_to: z.string().nullable().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_send(a) }] }))
  server.registerTool('neighbors_list',
    { description: '列出当前在线的其他邻居及其正在做什么。', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.neighbors_list({}) }] }))
  server.registerTool('neighbors_status',
    { description: '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。',
      inputSchema: { from: z.string(), text: z.string() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_status(a) }] }))
  server.registerTool('neighbors_read',
    { description: '手动查看广播或你自己信箱的最近消息（不影响自动投递）。as 填你的别名以读取私信。',
      inputSchema: { as: z.string().optional(), channel: z.enum(['all', 'broadcast', 'inbox']).optional(), limit: z.number().int().positive().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.neighbors_read(a) }] }))
  return server
}
if (isMain()) {
  await buildServer().connect(new StdioServerTransport())
}
