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
import { resolveAlias, aliasResolveBudget } from '../../../common/lib/identity.mjs'
import { sendMessage } from '../../../common/lib/send-core.mjs'
import { lockReacquireWarning, currentTimeAnchor, DESC_SEND, DESC_LIST, DESC_STATUS, DESC_READ, DESC_LOCK, DESC_LOCK_LIST, lockHeld, lockNotHeld, LOCK_RETRY_HINT, LOCK_WAITS_HOOK, lockWaitsAgent, lockReleased, lockNotFound, lockNotYours, NO_NEIGHBORS, REGISTRY_STALE, ONLINE_NEIGHBORS_HEAD, listLine, CHANNEL_ALIAS_NOT_READY, illegalResource, statusTooLong, statusUpdated, NO_MESSAGES, BROADCAST_LABEL, readLine, unknownLockOp, NO_ACTIVE_LOCKS, ACTIVE_LOCKS_HEAD, lockListLine } from '../../../common/lib/messages.mjs'
import { diag } from '../../../common/lib/diag.mjs'

// 锁文案构造（私有）：MCP 工具面是合并的 `lock`（见 handlers.lock），故这两段不挂到 handlers 上——
// handlers 的键须与已注册工具名一一对应（plugin-assets 测试以此为真值来源防漂移）。
async function lockAcquireText({ resource, wait = false, ttl_s, note }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(CHANNEL_ALIAS_NOT_READY)
  assertAlias(from)
  let r
  try { r = await lockAcquire(resource, from, { ttlS: ttl_s || 0, note }) } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock acquire res=${r.resource} by=${from} held=${r.held}${r.reentrant ? ' reentrant=1' : ''}${r.held ? '' : ` holder=${r.holder} state=${r.holderState}`}${ttl_s ? ` ttl_s=${ttl_s}` : ''}${wait ? ' wait=1' : ''}`)
  if (r.held) return lockHeld(r.resource, from, r.reentrant)
  const base = lockNotHeld(r.resource, r.holder, r.holderState)
  if (!wait) return `${base}${LOCK_RETRY_HINT}`
  const reAcquire = lockReacquireWarning(r.resource, from)
  // hook 模式（默认）：写 .waits 记录，区段释放/超时由 idle-rewake 复合谓词自动唤醒——无需手动武装、无 Bash 悬空引用。
  // from = 服务器解析出的本会话别名（等锁方身份），随 wait 记录留存供诊断。
  const arm = await armLockWait(sid, { id: `lock-${lockId(r.resource)}`, resource: r.resource, from })
  if (arm.armed) return `${base}\n${LOCK_WAITS_HOOK}\n${reAcquire}`
  // 回退（agent 模式 / sid 不可得 / 超 cap）：保留 watcher-run 指令（agent 模式 SessionStart 已注入，故文案为真）。
  return `${base}\n${lockWaitsAgent(r.resource)}\n${reAcquire}`
}
async function lockReleaseText({ resource }) {
  const from = await resolveAlias(sessionId(), aliasResolveBudget())
  if (!from) throw new Error(CHANNEL_ALIAS_NOT_READY)
  assertAlias(from)
  let r
  try { r = await lockRelease(resource, from) } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock release res=${r.resource} by=${from} released=${r.released}${r.released ? '' : ` reason=${r.reason}${r.holder ? ` holder=${r.holder}` : ''}`}`)
  if (r.released) return lockReleased(r.resource)
  if (r.reason === 'not-found') return lockNotFound(r.resource)
  return lockNotYours(r.resource, r.holder, from)
}

export const handlers = {
  // 薄委托：发送逻辑唯一实现在 common/lib/send-core.mjs（channel 的 reply 也走它）。
  // send 必须保留为 handlers 的键（plugin-assets 测试以 handlers 键为注册工具真值来源）。
  // 别名由服务器从注入的 sid 解析后注入（绝不信任模型给的 from），与 channel reply 对称。
  async send(a) {
    const from = await resolveAlias(sessionId(), aliasResolveBudget())
    if (!from) throw new Error(CHANNEL_ALIAS_NOT_READY)
    return sendMessage({ ...a, from })
  },
  async list() {
    const list = await listWithStatus()
    if (list.length === 0) {
      if (registryLooksStale()) return REGISTRY_STALE
      return NO_NEIGHBORS
    }
    const now = Date.now()
    const lines = list.map((x) => listLine(x.alias, x.text, timeLabel(x.statusTs, now)))
    return `${currentTimeAnchor(now)}${ONLINE_NEIGHBORS_HEAD}\n${lines.join('\n')}`
  },
  async status({ text }) {
    const from = await resolveAlias(sessionId(), aliasResolveBudget())
    if (!from) throw new Error(CHANNEL_ALIAS_NOT_READY)
    assertAlias(from)
    const t = text ?? ''
    const max = statusMaxChars() // 0=不限（默认信任）
    if (max > 0 && t.length > max) throw new Error(statusTooLong(t.length, max))
    await setStatus(from, t)
    return statusUpdated(from)
  },
  async read({ as = null, channel = 'all', limit = 20 }) {
    if (as) assertAlias(as)
    const out = []
    if (channel === 'all' || channel === 'broadcast') out.push(...listMessages(broadcastDir()))
    if ((channel === 'all' || channel === 'inbox') && as) { out.push(...listMessages(inboxNew(as)), ...listMessages(inboxCur(as))) }
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const n = Number.isInteger(limit) && limit > 0 ? limit : 20
    const recent = out.slice(-n)
    if (recent.length === 0) return NO_MESSAGES
    const now = Date.now()
    const lines = recent.map((m) => readLine({
      ref: shortRef(m.id), from: m.from, to: m.to === 'broadcast' ? BROADCAST_LABEL : m.to,
      label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '', body: m.body,
    }))
    return `${currentTimeAnchor(now)}\n${lines.join('\n')}`
  },
  // 合并的锁变更工具：一次授权即可 acquire/release（matched pair，同风险等级）。查看活动锁用只读 lock_list。
  async lock({ op, resource, wait = false, ttl_s, note }) {
    if (op === 'acquire') return lockAcquireText({ resource, wait, ttl_s, note })
    if (op === 'release') return lockReleaseText({ resource })
    throw new Error(unknownLockOp(op))
  },
  async lock_list() {
    const ls = await lockList()
    if (ls.length === 0) return NO_ACTIVE_LOCKS
    const lines = ls.map((l) => lockListLine(l.resource, l.holder, l.state, l.note))
    return `${currentTimeAnchor(Date.now())}${ACTIVE_LOCKS_HEAD}\n${lines.join('\n')}`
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
    { description: DESC_SEND,
      inputSchema: { to: aliasField, body: z.string(), reply_to: z.string().nullable().optional(), expects_reply: z.boolean().optional(), wake: z.boolean().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.send(a) }] }))
  server.registerTool('list',
    { description: DESC_LIST, inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.list({}) }] }))
  server.registerTool('status',
    { description: DESC_STATUS,
      inputSchema: { text: z.string() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.status(a) }] }))
  server.registerTool('read',
    { description: DESC_READ,
      inputSchema: { as: aliasField.optional(), channel: z.enum(['all', 'broadcast', 'inbox']).optional(), limit: z.number().int().positive().optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.read(a) }] }))
  server.registerTool('lock',
    { description: DESC_LOCK,
      inputSchema: { op: z.enum(['acquire', 'release']), resource: resourceField, wait: z.boolean().optional(), ttl_s: z.number().int().nonnegative().optional(), note: z.string().max(200).optional() } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.lock(a) }] }))
  server.registerTool('lock_list',
    { description: DESC_LOCK_LIST, inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.lock_list({}) }] }))
  return server
}
if (isMain()) {
  await buildServer().connect(new StdioServerTransport())
}
