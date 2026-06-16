import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { broadcastDir, inboxNew, inboxCur, assertAlias } from '../../../common/lib/paths.mjs'
import { listMessages, shortRef } from '../../../common/lib/store.mjs'
import { registryLooksStale } from '../../../common/lib/sessions.mjs'
import { setStatus, listWithStatus } from '../../../common/lib/status.mjs'
import { timeLabel } from '../../../common/lib/timefmt.mjs'
import { statusMaxChars } from '../../../common/lib/config.mjs'
import { lockAcquire, lockRelease, lockList, lockId } from '../../../common/lib/locks.mjs'
import { sessionId, armLockWait } from '../../../common/lib/waits.mjs'
import { sendMessage } from '../../../common/lib/send-core.mjs'
import { lockReacquireWarning, currentTimeAnchor } from '../../../common/lib/messages.mjs'
import { diag } from '../../../common/lib/diag.mjs'

// 锁文案构造（私有）：MCP 工具面是合并的 `lock`（见 handlers.lock），故这两段不挂到 handlers 上——
// handlers 的键须与已注册工具名一一对应（plugin-assets 测试以此为真值来源防漂移）。
async function lockAcquireText({ resource, wait = false, ttl_s, note, from }) {
  if (!from) throw new Error('缺少 from：请填入本会话别名。')
  assertAlias(from)
  let r
  try { r = await lockAcquire(resource, from, { ttlS: ttl_s || 0, note }) } catch (e) { throw new Error(`非法 resource：${e.message}`) }
  diag(`lock acquire res=${r.resource} by=${from} held=${r.held}${r.reentrant ? ' reentrant=1' : ''}${r.held ? '' : ` holder=${r.holder} state=${r.holderState}`}${ttl_s ? ` ttl_s=${ttl_s}` : ''}${wait ? ' wait=1' : ''}`)
  if (r.held) return `✅ 你现在持有 ${r.resource}${r.reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(op="release", resource="${r.resource}", from="${from}")。`
  const base = `❌ 你未持有 ${r.resource}；当前持有者 ${r.holder}（${r.holderState}）。`
  if (!wait) return `${base} 可稍后重试，或改用不冲突的区段 / 广播协调。`
  const reAcquire = lockReacquireWarning(r.resource, from)
  // hook 模式（默认）：写 .waits 记录，区段释放/超时由 idle-rewake 复合谓词自动唤醒——无需手动武装、无 Bash 悬空引用。
  const arm = await armLockWait(sessionId(), { id: `lock-${lockId(r.resource)}`, resource: r.resource, from })
  if (arm.armed) return `${base}\n结束本回合即可——该区段释放或等待超时时会自动唤醒你（无需手动武装）。\n${reAcquire}`
  // 回退（agent 模式 / sid 不可得 / 超 cap）：保留 watcher-run 指令（agent 模式 SessionStart 已注入，故文案为真）。
  return `${base}\n要等其释放后被唤醒：以 run_in_background 运行你的 watcher-run 命令（SessionStart/提醒里给过，含你的 session_id 与别名）并在末尾追加  --lock-free "${r.resource}"  ，然后结束本回合。\n${reAcquire}`
}
async function lockReleaseText({ resource, from }) {
  if (!from) throw new Error('缺少 from。')
  assertAlias(from)
  let r
  try { r = await lockRelease(resource, from) } catch (e) { throw new Error(`非法 resource：${e.message}`) }
  diag(`lock release res=${r.resource} by=${from} released=${r.released}${r.released ? '' : ` reason=${r.reason}${r.holder ? ` holder=${r.holder}` : ''}`}`)
  if (r.released) return `✅ 已释放 ${r.resource}。`
  if (r.reason === 'not-found') return `${r.resource} 当前无人持有，无需释放。`
  return `未释放：${r.resource} 由 ${r.holder} 持有，非你（${from}）所持。`
}

export const handlers = {
  // 薄委托：发送逻辑唯一实现在 common/lib/send-core.mjs（channel 的 reply 也走它）。
  // send 必须保留为 handlers 的键（plugin-assets 测试以 handlers 键为注册工具真值来源）。
  async send(a) { return sendMessage(a) },
  async list() {
    const list = await listWithStatus()
    if (list.length === 0) {
      if (registryLooksStale()) return '（在线发现可能已失效：注册表里有会话文件但均无法识别，疑因平台升级改了格式。消息收发不受影响；若持续，请更新 neighbors 插件。）'
      return '当前没有其他在线邻居。'
    }
    const now = Date.now()
    const lines = list.map((x) => {
      const label = timeLabel(x.statusTs, now)
      return `- ${x.alias}：${x.text ?? '（无任务简述）'}${label ? `（${label}）` : ''}`
    })
    return `${currentTimeAnchor(now)}在线邻居：\n${lines.join('\n')}`
  },
  async status({ from, text }) {
    if (!from) throw new Error('缺少 from：请填入本会话别名。')
    assertAlias(from)
    const t = text ?? ''
    const max = statusMaxChars() // 0=不限（默认信任）
    if (max > 0 && t.length > max) throw new Error(`状态过长（${t.length}>${max} 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。`)
    await setStatus(from, t)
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
    return `${currentTimeAnchor(now)}\n${lines.join('\n')}`
  },
  // 合并的锁变更工具：一次授权即可 acquire/release（matched pair，同风险等级）。查看活动锁用只读 lock_list。
  async lock({ op, resource, wait = false, ttl_s, note, from }) {
    if (op === 'acquire') return lockAcquireText({ resource, wait, ttl_s, note, from })
    if (op === 'release') return lockReleaseText({ resource, from })
    throw new Error(`未知 op="${op ?? ''}"：用 "acquire" 或 "release"（查看活动锁用只读 lock_list）。`)
  },
  async lock_list() {
    const ls = await lockList()
    if (ls.length === 0) return '当前没有活动的资源锁。'
    const lines = ls.map((l) => `- ${l.resource} ← ${l.holder}（${l.state}${l.note ? `；${l.note}` : ''}）`)
    return `${currentTimeAnchor(Date.now())}活动资源锁：\n${lines.join('\n')}`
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
    { description: '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。若确需对方回应，设 expects_reply=true（消息会标注“期待回应”；对方无相关信息时可不回，发起方超时自决）。广播默认不打断 idle 会话（避免惊群）；若这条广播确需立即唤醒全体 idle 接收方，设 wake=true（私信始终唤醒、无需 wake）。',
      inputSchema: { from: aliasField, to: aliasField, body: z.string(), reply_to: z.string().nullable().optional(), expects_reply: z.boolean().optional(), wake: z.boolean().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.send(a) }] }))
  server.registerTool('list',
    { description: '列出当前在线的邻居（含你自己）、各自正在做什么、以及状态新鲜度（如“5 分钟前”，便于判断状态是否已过时）。呈现给用户时排除你自己。', inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.list({}) }] }))
  server.registerTool('status',
    { description: '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。',
      inputSchema: { from: aliasField, text: z.string() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.status(a) }] }))
  server.registerTool('read',
    { description: '手动查看最近消息（不影响自动投递）：默认 channel="all" 合并广播与你自己的信箱；channel 可限定 "broadcast" 或 "inbox"。as 填你的别名以读取私信（inbox）。',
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
