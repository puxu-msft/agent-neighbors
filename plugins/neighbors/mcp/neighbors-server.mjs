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
import { broadcastMinInterval, messageMaxChars, statusMaxChars } from '../scripts/lib/config.mjs'
import { broadcastWaitSeconds } from '../scripts/lib/ratelimit.mjs'
import { ulid } from '../scripts/lib/ulid.mjs'
import { lockAcquire, lockRelease, lockList } from '../scripts/lib/locks.mjs'

// 诊断旁路：详情走 stderr → Claude Code 收进 MCP server 日志（`--debug` 可见、落盘），0 模型上下文 token。
// 默认开；置 NEIGHBORS_DIAG=0 静音（如测试）。⚠️ stdout 是 JSON-RPC 通道，严禁写——只用 stderr。
function diag(line) { if (process.env.NEIGHBORS_DIAG !== '0') { try { process.stderr.write(`[neighbors] ${line}\n`) } catch { /* noop */ } } }

// 锁文案构造（私有）：MCP 工具面是合并的 `lock`（见 handlers.lock），故这两段不挂到 handlers 上——
// handlers 的键须与已注册工具名一一对应（plugin-assets 测试以此为真值来源防漂移）。
function lockAcquireText({ resource, wait = false, ttl_s, note, from }) {
  if (!from) throw new Error('缺少 from：请填入本会话别名。')
  assertAlias(from)
  let r
  try { r = lockAcquire(resource, from, { ttlS: ttl_s || 0, note }) } catch (e) { throw new Error(`非法 resource：${e.message}`) }
  diag(`lock acquire res=${r.resource} by=${from} held=${r.held}${r.reentrant ? ' reentrant=1' : ''}${r.held ? '' : ` holder=${r.holder} state=${r.holderState}`}${ttl_s ? ` ttl_s=${ttl_s}` : ''}${wait ? ' wait=1' : ''}`)
  if (r.held) return `✅ 你现在持有 ${r.resource}${r.reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(op="release", resource="${r.resource}", from="${from}")。`
  const base = `❌ 你未持有 ${r.resource}；当前持有者 ${r.holder}（${r.holderState}）。`
  if (!wait) return `${base} 可稍后重试，或改用不冲突的区段 / 广播协调。`
  return `${base}\n要等其释放后被唤醒：以 run_in_background 运行你的 watcher-run 命令（SessionStart/提醒里给过，含你的 session_id 与别名）并在末尾追加  --lock-free "${r.resource}"  ，然后结束本回合。\n⚠️ 被唤醒（lock-maybe-free）只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource="${r.resource}", from="${from}")，仅当返回 ✅ 才可进入该区段。`
}
function lockReleaseText({ resource, from }) {
  if (!from) throw new Error('缺少 from。')
  assertAlias(from)
  let r
  try { r = lockRelease(resource, from) } catch (e) { throw new Error(`非法 resource：${e.message}`) }
  diag(`lock release res=${r.resource} by=${from} released=${r.released}${r.released ? '' : ` reason=${r.reason}${r.holder ? ` holder=${r.holder}` : ''}`}`)
  if (r.released) return `✅ 已释放 ${r.resource}。`
  if (r.reason === 'not-found') return `${r.resource} 当前无人持有，无需释放。`
  return `未释放：${r.resource} 由 ${r.holder} 持有，非你（${from}）所持。`
}

export const handlers = {
  async send({ from, to, body, reply_to = null, expects_reply = false }) {
    if (!from) throw new Error('缺少 from：请填入你在 SessionStart 收到的本会话别名。')
    if (!to) throw new Error('缺少 to：填 "broadcast" 或某邻居别名。')
    assertAlias(from)
    const text = body ?? ''
    const max = messageMaxChars() // 0=不限（默认信任）
    if (max > 0 && text.length > max) throw new Error(`消息过长（${text.length}>${max} 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。`)
    const row = { id: ulid(), ts: new Date().toISOString(), from, to, body: text, reply_to }
    if (expects_reply) row.expects_reply = true
    let base
    if (to === 'broadcast') {
      const min = broadcastMinInterval()
      if (min > 0) {
        const wait = broadcastWaitSeconds(listMessages(broadcastDir()), from, Date.now(), min)
        if (wait > 0) throw new Error(`广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。`)
      }
      writeMessage(broadcastDir(), broadcastTmpDir(), row); base = `已发送广播（id=${row.id}）。`
    } else {
      assertAlias(to)
      if (to === from) throw new Error('to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。')
      if (!onlineAliases().some((o) => o.alias === to)) throw new Error(`目标邻居 "${to}" 不在线或不存在；先用 list 查看。`)
      writeMessage(inboxNew(to), inboxTmp(to), row); base = `已发送给 ${to}（id=${row.id}）。`
    }
    diag(`send id=${row.id} ${from}→${to} len=${text.length}${expects_reply ? ' expects_reply=1' : ''}${reply_to ? ` reply_to=${reply_to}` : ''}`)
    if (!expects_reply) return base
    const resp = to !== 'broadcast' ? ` --responder ${to}` : ''
    return `${base}\n期待回应。要等应答被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to ${row.id}${resp}  ，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问或继续。`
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
    const max = statusMaxChars() // 0=不限（默认信任）
    if (max > 0 && t.length > max) throw new Error(`状态过长（${t.length}>${max} 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。`)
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
  // 合并的锁变更工具：一次授权即可 acquire/release（matched pair，同风险等级）。查看活动锁用只读 lock_list。
  async lock({ op, resource, wait = false, ttl_s, note, from }) {
    if (op === 'acquire') return lockAcquireText({ resource, wait, ttl_s, note, from })
    if (op === 'release') return lockReleaseText({ resource, from })
    throw new Error(`未知 op="${op ?? ''}"：用 "acquire" 或 "release"（查看活动锁用只读 lock_list）。`)
  },
  async lock_list() {
    const ls = lockList()
    if (ls.length === 0) return '当前没有活动的资源锁。'
    const lines = ls.map((l) => `- ${l.resource} ← ${l.holder}（${l.state}${l.note ? `；${l.note}` : ''}）`)
    return `当前时间 ${nowStamp(Date.now())}。活动资源锁：\n${lines.join('\n')}`
  },
}

// MCP 边界校验：zod 已在 MCP bundle 内，用 .regex() 在协议层就拒掉非法别名（结构化报错，
// 与 handler 里的 assertAlias 路径穿越防御互为纵深）。to 的别名正则同时容纳 "broadcast"。
const aliasField = z.string().regex(/^[a-z0-9-]+$/, '别名仅允许小写字母、数字、连字符')
// 锁资源前缀：协议层先拒控制字符/反斜杠/绝对路径前导；canonicalizeResource 再做 normalize + 逃逸断言。
const resourceField = z.string().min(1).max(256).regex(/^[A-Za-z0-9._/-]+$/, 'resource 仅允许字母数字与 . _ / -（仓库相对路径前缀）')

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
export function buildServer() {
  const server = new McpServer({ name: 'chat', version: '0.2.0' })
  server.registerTool('send',
    { description: '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。',
      inputSchema: { from: aliasField, to: aliasField, body: z.string(), reply_to: z.string().nullable().optional(), expects_reply: z.boolean().optional() } },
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
  server.registerTool('lock',
    { description: '认领/释放资源区段（路径前缀，advisory 协作锁）。op="acquire" 认领（被占且 wait=true 时返回“武装等待”指令）；op="release" 释放（仅持有者可）。from 必填本会话别名。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入该区段。查看活动锁用只读 lock_list。',
      inputSchema: { op: z.enum(['acquire', 'release']), resource: resourceField, wait: z.boolean().optional(), ttl_s: z.number().int().nonnegative().optional(), note: z.string().max(200).optional(), from: aliasField } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.lock(a) }] }))
  server.registerTool('lock_list',
    { description: '列出当前所有活动的资源区段锁及其持有者与状态。', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.lock_list({}) }] }))
  return server
}
if (isMain()) {
  await buildServer().connect(new StdioServerTransport())
}
