// 第三方依赖(SDK/zod)经 _deps.mjs 的 createRequire shim 解析(裸 ESM import 不走 NODE_PATH，实测会崩)。
// 本 impl 仅由 bootstrap(neighbors-server.mjs)在依赖就绪后动态 import，故顶层 import _deps 必成功。
import { McpServer, StdioServerTransport, z } from './_deps.mjs'
import { exitOnDisconnect } from './_exit-on-disconnect.mjs'
import { assertAlias, canonicalizeTarget } from '../lib/paths.mjs'
import { shortRef } from '../lib/store.mjs'
import { getMessageStore, assertBackendReady } from '../lib/storage/index.mjs'
import { repliedRefsBy } from '../lib/deliver.mjs'
import { selectMessages } from '../lib/querycore.mjs'
import { registryLooksStale } from '../lib/sessions.mjs'
import { setStatus, listWithStatus } from '../lib/status.mjs'
import { timeLabel } from '../lib/timefmt.mjs'
import { statusMaxChars } from '../lib/config.mjs'
import { lockAcquire, lockRelease, lockList, lockId, lockSubscribe, lockUnsubscribe, listLockSubscribers, lockHandoff } from '../lib/locks.mjs'
import { sessionId, armLockWait, removeWait, readWaits } from '../lib/waits.mjs'
import { resolveAlias, aliasResolveBudget } from '../lib/identity.mjs'
import { sidForAlias } from '../lib/alias-claim.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { lockReacquireWarning, currentTimeAnchor, descSend, descList, descStatus, descQuery, queryLine, queryBlock, queryPageFooter, queryCursorConflict, queryRefNotFound, queryRefAmbiguous, descLock, descLockList, lockHeld, lockNotHeld, lockRetryHint, lockWaitsHook, lockWaitsAgent, lockReleased, lockNotFound, lockNotYours, noNeighbors, registryStale, listBlock, channelAliasNotReady, illegalResource, statusTooLong, statusUpdated, noMessages, broadcastLabel, unknownLockAction, noActiveLocks, lockListBlock, lockSubscribed, lockUnsubscribed, lockSubscribeNoArm, lockHandedTo } from '../lib/messages.mjs'
import { diag } from '../lib/diag.mjs'

// 锁文案构造（私有）：MCP 工具面是合并的 `lock`（见 handlers.lock），故这两段不挂到 handlers 上——
// handlers 的键须与已注册工具名一一对应（plugin-assets 测试以此为真值来源防漂移）。
// 武装 lock-free wait + 登记订阅（acquire wait:true 与显式 subscribe 共用）。
// arm 成功(hook) 或 agent 模式 → 登记订阅(释放方可枚举/交接)；cap 满/无 sid → 不登记(F7：不留醒不来的悬空订阅)。返回 arm 结果。
async function armAndSubscribe(sid, target, from) {
  const arm = await armLockWait(sid, { id: `lock-${lockId(target.ns, target.canonical)}`, ns: target.ns, resource: target.canonical, from })
  if (arm.armed || arm.reason === 'agent') await lockSubscribe(target.ns, target.canonical, { alias: from, sid })
  return arm
}
async function lockAcquireText({ op, path, wait = false, ttl_s, note }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target, r
  try {
    target = canonicalizeTarget({ op, path })
    r = await lockAcquire(target.ns, target.canonical, from, { ttlS: ttl_s || 0, note })
  } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock acquire ns=${r.ns} res=${r.resource} by=${from} held=${r.held}${r.reentrant ? ' reentrant=1' : ''}${r.held ? '' : ` holder=${r.holder} state=${r.holderState}`}${ttl_s ? ` ttl_s=${ttl_s}` : ''}${wait ? ' wait=1' : ''}`)
  if (r.held) return lockHeld({ resource: r.resource, ns: r.ns, from, reentrant: r.reentrant })
  const base = lockNotHeld({ resource: r.resource, holder: r.holder, state: r.holderState })
  if (!wait) return `${base}${lockRetryHint()}`
  const reAcquire = lockReacquireWarning({ resource: r.resource, ns: r.ns, from })
  // hook 模式（默认）：写 .waits 记录 + 登记订阅，区段释放/交接/超时由 idle-rewake 复合谓词自动唤醒。
  const arm = await armAndSubscribe(sid, target, from)
  if (arm.armed) return `${base}\n${lockWaitsHook()}\n${reAcquire}`
  if (arm.reason === 'agent') return `${base}\n${lockWaitsAgent({ ns: target.ns, resource: target.canonical })}\n${reAcquire}`
  // cap 满/无 sid：无法自动唤醒、未登记订阅 → 仅提示稍后重试。
  return `${base}${lockRetryHint()}`
}
// 选 notify=one 的交接目标：to 指定 → 该别名；否则 FIFO 最早活订阅者。
// **按 sid 复核**（MAJOR-1）：候选须仍有活的 lock-free wait（readWaits 命中 lock-<id> 且未过期），
// 排除别名回收造成的幽灵订阅（旧 sid 已死、.waits/<sid>/ 不存在 → 交接会唤醒落空）。agent 模式无 .waits → 不作交接目标，退化 all。
async function chooseHandoffTarget(target, to) {
  const subs = await listLockSubscribers(target.ns, target.canonical) // 已滤 DEAD、FIFO
  const cands = to ? subs.filter((s) => s.alias === to) : subs
  const waitId = `lock-${lockId(target.ns, target.canonical)}`
  for (const s of cands) {
    const live = (await readWaits(s.sid)).some((w) => w.id === waitId && w.kind === 'lock-free' && w.deadline > Date.now())
    if (live) return s
  }
  return null
}
async function lockReleaseText({ op, path, notify = 'all', to }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  // notify=one：把锁原子交接给一个订阅者（ta 经 lockHeldByMe 谓词被唤醒、醒来即持有）。
  if (notify === 'one') {
    const chosen = await chooseHandoffTarget(target, to)
    if (chosen) {
      const h = await lockHandoff(target.ns, target.canonical, from, chosen.alias)
      if (h.handed) {
        await lockUnsubscribe(target.ns, target.canonical, chosen.sid) // 被交接者已得锁，移出订阅（其 wait 由它自己 settle 时清）
        diag(`lock handoff ns=${target.ns} res=${target.canonical} from=${from} to=${chosen.alias}`)
        return lockHandedTo({ resource: target.canonical, ns: target.ns, to: chosen.alias })
      }
      // handoff 失败（FS 窄缝被抢 / holder 已变）→ 退化 notify=all（下方），绝不发"已交接"误导
    }
    // 无合格交接目标 / handoff 失败 → 退化 all
  }
  // notify=all（默认 / 退化）：释放锁 + 清订阅（订阅者经 lockFree 谓词各自被唤醒重抢）。
  let r
  try { r = await lockRelease(target.ns, target.canonical, from) } catch (e) { throw new Error(illegalResource(e.message)) }
  diag(`lock release ns=${target.ns} res=${r.resource} by=${from} released=${r.released}${r.released ? '' : ` reason=${r.reason}${r.holder ? ` holder=${r.holder}` : ''}`}`)
  if (r.released) {
    for (const s of await listLockSubscribers(target.ns, target.canonical)) await lockUnsubscribe(target.ns, target.canonical, s.sid)
    return lockReleased(r.resource)
  }
  if (r.reason === 'not-found') return lockNotFound(r.resource)
  return lockNotYours({ resource: r.resource, holder: r.holder, from })
}
async function lockSubscribeText({ op, path }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  const arm = await armAndSubscribe(sid, target, from)
  diag(`lock subscribe ns=${target.ns} res=${target.canonical} by=${from} armed=${arm.armed}${arm.armed ? '' : ` reason=${arm.reason}`}`)
  if (arm.armed) return `${lockSubscribed({ resource: target.canonical, ns: target.ns })}\n${lockWaitsHook()}`
  if (arm.reason === 'agent') return `${lockSubscribed({ resource: target.canonical, ns: target.ns })}\n${lockWaitsAgent({ ns: target.ns, resource: target.canonical })}`
  return lockSubscribeNoArm() // cap 满/无 sid：拒绝（不留悬空订阅）
}
async function lockUnsubscribeText({ op, path }) {
  const sid = sessionId()
  const from = await resolveAlias(sid, aliasResolveBudget())
  if (!from) throw new Error(channelAliasNotReady())
  assertAlias(from)
  let target
  try { target = canonicalizeTarget({ op, path }) } catch (e) { throw new Error(illegalResource(e.message)) }
  await lockUnsubscribe(target.ns, target.canonical, sid)
  await removeWait(sid, `lock-${lockId(target.ns, target.canonical)}`) // 拆除对应 lock-free wait
  diag(`lock unsubscribe ns=${target.ns} res=${target.canonical} by=${from}`)
  return lockUnsubscribed({ resource: target.canonical, ns: target.ns })
}

export const handlers = {
  // 薄委托：发送逻辑唯一实现在 lib/send-core.mjs（channel 的 reply 也走它）。
  // send 必须保留为 handlers 的键（plugin-assets 测试以 handlers 键为注册工具真值来源）。
  // 别名由服务器从注入的 sid 解析后注入（绝不信任模型给的 from），与 channel reply 对称。
  async send(a) {
    const from = await resolveAlias(sessionId(), aliasResolveBudget())
    if (!from) throw new Error(channelAliasNotReady())
    return sendMessage({ ...a, from })
  },
  async list() {
    const list = await listWithStatus()
    if (list.length === 0) {
      if (registryLooksStale()) return registryStale()
      return noNeighbors()
    }
    const now = Date.now()
    const rows = list.map((x) => ({ alias: x.alias, text: x.text, label: timeLabel(x.statusTs, now) }))
    return listBlock({ anchor: currentTimeAnchor(now), rows })
  },
  async status({ text }) {
    const from = await resolveAlias(sessionId(), aliasResolveBudget())
    if (!from) throw new Error(channelAliasNotReady())
    assertAlias(from)
    const t = text ?? ''
    const max = statusMaxChars() // 0=不限（默认信任）
    if (max > 0 && t.length > max) throw new Error(statusTooLong({ len: t.length, max }))
    await setStatus(sessionId(), from, t) // status 按 sid keyed（§2.1），记录内嵌 alias 作展示名
    return statusUpdated(from)
  },
  async query({ channel, as = null, sender = null, unanswered = false, contains = null, before = null, after = null, offset = 0, limit = 20 }) {
    if (before && after) throw new Error(queryCursorConflict())
    // 视角：留空=自己（与 send 同源解析）。inbox 渠道决定看谁的信箱；unanswered 以此为应回复者。
    const viewer = as || await resolveAlias(sessionId(), aliasResolveBudget())
    if (viewer) assertAlias(viewer)
    if (sender) assertAlias(sender)
    const lim = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 100)
    const ms = getMessageStore()
    // 定界
    let scoped
    if (channel === 'inbox') {
      if (!viewer) throw new Error(channelAliasNotReady())
      // 信箱按 sid keyed（§2.1）：viewer 别名 → 当前持有者 sid（自己看自己亦同——claim 记录存在）。
      const viewerSid = await sidForAlias(viewer)
      scoped = viewerSid ? [
        ...await ms.list({ kind: 'inbox', sid: viewerSid, box: 'new' }),
        ...await ms.list({ kind: 'inbox', sid: viewerSid, box: 'cur' }),
      ] : []
      // new∩cur 残留去重（崩溃残留：同 id 可能并存）——按 id 保一条
      const seen = new Set(); scoped = scoped.filter((m) => m && m.id && !seen.has(m.id) && seen.add(m.id))
    } else {
      scoped = await ms.list({ kind: 'broadcast' })
    }
    // unanswered 需要 as 已回复集（仅当启用时扫，扫候选发件人 + 广播）
    let repliedRefs = null
    if (unanswered) {
      const senders = [...new Set(scoped.filter((m) => m && m.expects_reply === true && m.from !== viewer).map((m) => m.from))]
      repliedRefs = await repliedRefsBy(viewer, senders)
    }
    const r = selectMessages(scoped, { sender, contains, unanswered, viewer, repliedRefs, before, after, offset, limit: lim })
    if (r.error === 'not-found') throw new Error(queryRefNotFound(r.ref))
    if (r.error === 'ambiguous') throw new Error(queryRefAmbiguous(r.ref))
    if (r.page.length === 0) return noMessages()
    const now = Date.now()
    const lines = r.page.map((m) => queryLine({
      ref: shortRef(m.id), from: m.from,
      to: m.to === 'broadcast' ? broadcastLabel() : m.to,
      label: timeLabel(m.ts, now), replyRef: m.reply_to ? shortRef(m.reply_to) : '', body: m.body,
    }))
    const footer = r.footerDir ? queryPageFooter({ dir: r.footerDir, channel, ref: r.footerRef }) : ''
    return queryBlock({ anchor: currentTimeAnchor(now), lines, footer })
  },
  // 合并的锁变更工具：一次授权即可 acquire/release/subscribe/unsubscribe（matched group，同风险等级）。查看活动锁用只读 lock_list。
  // 目标 op/path 二选一由 canonicalizeTarget 在 handler 边界强制（恰一，挡空串/双填/全空 → illegalResource）。
  async lock({ action, op, path, wait = false, ttl_s, note, notify, to }) {
    if (action === 'acquire') return lockAcquireText({ op, path, wait, ttl_s, note })
    if (action === 'release') return lockReleaseText({ op, path, notify, to })
    if (action === 'subscribe') return lockSubscribeText({ op, path })
    if (action === 'unsubscribe') return lockUnsubscribeText({ op, path })
    throw new Error(unknownLockAction(action))
  },
  async lock_list() {
    const ls = await lockList()
    if (ls.length === 0) return noActiveLocks()
    const rows = await Promise.all(ls.map(async (l) => ({
      resource: l.resource, ns: l.ns, holder: l.holder, state: l.state, note: l.note,
      subscribers: (await listLockSubscribers(l.ns, l.resource)).map((s) => s.alias),
    })))
    return lockListBlock({ anchor: currentTimeAnchor(Date.now()), rows })
  },
}

// MCP 边界校验：zod 已在 MCP bundle 内，用 .regex() 在协议层就拒掉非法别名（结构化报错，
// 与 handler 里的 assertAlias 路径穿越防御互为纵深）。to 的别名正则同时容纳 "broadcast"。
const aliasField = z.string().regex(/^[a-z0-9-]+$/, '别名仅允许小写字母、数字、连字符')
// 锁资源前缀：协议层先拒控制字符/反斜杠/绝对路径前导；canonicalizeResource 再做 normalize + 逃逸断言。
const resourceField = z.string().min(1).max(256).regex(/^[A-Za-z0-9._/-]+$/, 'resource 仅允许字母数字与 . _ / -（仓库相对路径前缀）')
// op 命名空间名：扁平标识符，禁 / 与 :（与 canonicalizeOp 对齐）。op/path 二选一在 canonicalizeTarget 强制（恰一，挡空串/双填/全空 → illegalResource）。
const opField = z.string().min(1).max(256).regex(/^[A-Za-z0-9._-]+$/, 'op 仅允许字母数字与 . _ -（扁平名，禁 / 与 :）')

export function buildServer() {
  const server = new McpServer({ name: 'chat', version: '0.2.0' })
  const dSend = descSend()
  server.registerTool('send',
    { description: dSend.summary,
      inputSchema: { to: aliasField.describe(dSend.params.to), body: z.string().describe(dSend.params.body), reply_to: z.string().nullable().optional().describe(dSend.params.reply_to), expects_reply: z.boolean().optional().describe(dSend.params.expects_reply), wake: z.boolean().optional().describe(dSend.params.wake) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.send(a) }] }))
  server.registerTool('list',
    { description: descList(), inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.list({}) }] }))
  const dStatus = descStatus()
  server.registerTool('status',
    { description: dStatus.summary,
      inputSchema: { text: z.string().describe(dStatus.params.text) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.status(a) }] }))
  const dQuery = descQuery()
  server.registerTool('query',
    { description: dQuery.summary,
      inputSchema: { channel: z.enum(['broadcast', 'inbox']).describe(dQuery.params.channel), as: aliasField.optional().describe(dQuery.params.as), sender: aliasField.optional().describe(dQuery.params.sender), unanswered: z.boolean().optional().describe(dQuery.params.unanswered), contains: z.string().optional().describe(dQuery.params.contains), before: z.string().optional().describe(dQuery.params.before), after: z.string().optional().describe(dQuery.params.after), offset: z.number().int().nonnegative().optional().describe(dQuery.params.offset), limit: z.number().int().positive().optional().describe(dQuery.params.limit) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.query(a) }] }))
  const dLock = descLock()
  server.registerTool('lock',
    { description: dLock.summary,
      inputSchema: { action: z.enum(['acquire', 'release', 'subscribe', 'unsubscribe']).describe(dLock.params.action), op: opField.optional().describe(dLock.params.op), path: resourceField.optional().describe(dLock.params.path), wait: z.boolean().optional().describe(dLock.params.wait), ttl_s: z.number().int().nonnegative().optional().describe(dLock.params.ttl_s), note: z.string().max(200).optional().describe(dLock.params.note), notify: z.enum(['one', 'all']).optional().describe(dLock.params.notify), to: aliasField.optional().describe(dLock.params.to) } },
    async (a) => ({ content: [{ type: 'text', text: await handlers.lock(a) }] }))
  server.registerTool('lock_list',
    { description: descLockList(), inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await handlers.lock_list({}) }] }))
  return server
}

// 由 bootstrap(neighbors-server.mjs)在依赖就绪后调用：连 stdio 传输启动 chat MCP server。
export async function runStdio() {
  // 启动期 fail-fast：配为 redis 但不可达时打印清晰原因并非零退出（终止 server，避免带病运行/无效调用）。
  try {
    await assertBackendReady()
  } catch (e) {
    process.stderr.write(`[neighbors] ${e.message}\n`)
    process.exit(1)
  }
  const transport = new StdioServerTransport()
  await buildServer().connect(transport)
  exitOnDisconnect(transport) // 客户端断开即自退(stdio client-owned；防 WSL/init 下孤儿累积)
}
