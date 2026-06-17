import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirs, broadcastDir, broadcastTmpDir, inboxNew, inboxTmp, ensureInbox } from '../common/lib/paths.mjs'
import { writeMessage } from '../common/lib/store.mjs'
import { handlers } from '../plugins/neighbors/mcp/neighbors-server.mjs'
import { sendMessage } from '../common/lib/send-core.mjs'
import { registerActive } from './helpers.mjs'
import { noNeighbors, noMessages, noActiveLocks } from '../common/lib/messages.mjs'

// neighbors-server handler 输出的**行为 / 结构**断言（非逐字钉死展示文案）：
// 报错判别类别 / 抛出，成功判行为，行格式只钉结构骨架（分隔符 `[#…→…]` / `←` / `↩#` / 字段存在），
// 措辞 prose（描述/提示/报错整句/头）随时可改、不在此守 byte——见 [[tests-assert-behavior-not-template-prose]]。
// send/status/lock 不再收 from——发方别名由服务器从 CLAUDE_CODE_SESSION_ID 解析 .self 回填；
// 故行为型用例须设 sid + registerActive(别名, sid)；"别名未就绪"用例不注册、靠 TRIES=1 快速返回 null。
beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'srvout-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  process.env.NEIGHBORS_ALIAS_TRIES = '1'
  process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  ensureDirs()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.NEIGHBORS_ALIAS_TRIES
  delete process.env.NEIGHBORS_ALIAS_GAP_MS
})
// 以某会话身份执行：设 sid（→resolveAlias 解析出该别名），跑完恢复。
async function asAlias(alias, sid, fn) {
  await registerActive(alias, sid)
  process.env.CLAUDE_CODE_SESSION_ID = sid
  try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
}

// ── list ──
test('list 空态：返回无邻居消息（行为：选对消息，措辞自由可改）', async () => {
  assert.equal(await handlers.list({}), noNeighbors())
})
test('list 把在线邻居逐行列出（结构：每邻居一行）', async () => {
  await registerActive('jade-owl', 's2')
  const t = await handlers.list({})
  assert.ok(t.split('\n').some((l) => l.startsWith('- ') && l.includes('jade-owl')), '应有 jade-owl 的列表行')
})

// ── status ──
test('status 别名未就绪 → 抛错', async () => {
  // 未注册 .self → resolveAlias 即返回 null（TRIES=1）。
  await assert.rejects(() => handlers.status({ text: 'x' }), /尚未就绪/)
})
test('status 成功更新', async () => {
  assert.match(await asAlias('amber-fox', 'sA', () => handlers.status({ text: 'hi' })), /已更新/)
})
test('status 过长 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.status({ text: 'x'.repeat(11) })), /过长|精简/)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS }
})

// ── query ──
test('query 空态：返回无消息', async () => {
  assert.equal(await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' })), noMessages())
})
test('query broadcast 行结构骨架（#编号 / from→to / 回复标记 / body）', async () => {
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' }))
  assert.match(t, /\[#234567 jade-owl→/, '广播行结构')
  assert.match(t, /↩#234567\] 回帖/, '回复标记 + body')
})
test('query inbox 渠道只出私信、用真实收件方', async () => {
  ensureInbox('amber-fox')
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01BCAST0000001', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '广播', reply_to: null })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01PRIV00000001', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '私信', reply_to: null })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox' }))
  assert.match(t, /jade-owl→amber-fox/, 'inbox 行用真实收件方')
  assert.ok(!t.includes('广播'), 'inbox 渠道不混广播')
})
test('query before/after 互斥 → 抛错', async () => {
  await assert.rejects(
    () => asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast', before: 'x', after: 'y' })),
    /before 与 after/)
})
test('query unanswered：只剩 as 未回复的求回应私信', async () => {
  ensureInbox('amber-fox')
  const fresh = new Date().toISOString()
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01Q1AAAAAAAAAA', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问1', reply_to: null, expects_reply: true })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01Q2BBBBBBBBBB', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问2', reply_to: null, expects_reply: true })
  ensureInbox('jade-owl')
  writeMessage(inboxNew('jade-owl'), inboxTmp('jade-owl'), { id: '01R2CCCCCCCCCC', ts: fresh, from: 'amber-fox', to: 'jade-owl', body: '答2', reply_to: '01Q2BBBBBBBBBB' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox', unanswered: true }))
  assert.match(t, /问1/, 'q1 未回 → 保留')
  assert.ok(!t.includes('问2'), 'q2 已回 → 排除')
})

// ── lock action 错误 ──
test('lock 未知 action → 抛错', async () => {
  // 未知 action 在分发层即拒，先于别名解析，无需 sid。
  await assert.rejects(() => handlers.lock({ action: 'bogus', path: 'src/auth' }), /未知 action/)
})
test('lock acquire 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.lock({ action: 'acquire', path: 'src/auth' }), /尚未就绪/)
})
test('lock release 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.lock({ action: 'release', path: 'src/auth' }), /尚未就绪/)
})
test('lock acquire 非法 path → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: '../escape' })),
    /非法锁目标|不可逃出/)
})

// ── lock_list ──
test('lock_list 空态：返回无活动锁（行为：选对消息）', async () => {
  assert.equal(await handlers.lock_list(), noActiveLocks())
})
test('lock_list 行格式结构骨架（- resource ← holder；含 note / 无 note 两支）', async () => {
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: 'src/auth', note: '改登录' }))
  const withNote = await handlers.lock_list()
  assert.ok(withNote.split('\n').some((l) => /^- src\/auth ← amber-fox/.test(l)), '结构：- resource ← holder')
  assert.match(withNote, /改登录/, 'note 透传呈现')
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'release', path: 'src/auth' }))
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: 'src/db' }))
  const noNote = await handlers.lock_list()
  assert.ok(noNote.split('\n').some((l) => /^- src\/db ← amber-fox/.test(l)), '无 note 行结构')
})

// ── send-core 报错（group B2）──
// 缺 from 是 send-core 自身防御契约（handler 现自动解析别名，不再经此）——直测 sendMessage 守住该抛出行为。
test('sendMessage 缺 from → 抛错（send-core 防御契约）', async () => {
  await assert.rejects(() => sendMessage({ to: 'broadcast', body: 'x' }), /缺少 from/)
})
// handler 路径：别名未就绪 → 服务器解析失败先抛（到不了 send-core 的缺 from）。
test('send 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.send({ to: 'broadcast', body: 'x' }), /尚未就绪/)
})
test('send 缺 to → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ body: 'x' })), /缺少 to/)
})
test('send 消息过长 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'broadcast', body: 'x'.repeat(11) })),
      /过长|精简|拆分/)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS }
})
test('send 广播过频 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '60'
  try {
    await asAlias('amber-fox', 'sA', async () => {
      await handlers.send({ to: 'broadcast', body: '1' })
      await assert.rejects(() => handlers.send({ to: 'broadcast', body: '2' }), /过于频繁|请再等/)
    })
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL }
})
test('send 自发自收 → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'amber-fox', body: 'x' })),
    /自己|自发自收/)
})
test('send 目标不在线 → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'ghost', body: 'x' })),
    /不在线|不存在/)
})
