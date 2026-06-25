import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { sendMessage } from '../lib/send-core.mjs'
import { registerActive } from './helpers.mjs'
import { noPeers, noMessages } from '../lib/messages.mjs'
import { getMessageStore, __resetStores, getRoomStore } from '../lib/storage/index.mjs'
import { PROJECT_RID } from '../lib/room.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'

// 阶段1 Redis 单后端：消息/self/lock 全经 Redis 端口。用独立 namespace 隔离键空间，
// 每个测试前 flush 本前缀（不 flushDb 全库，避免跨文件并行互相清空）。
const NS = 'test-server-outputs'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 经 Redis 消息端口播种（替代裸 FS writeMessage；handlers 现经 store 读，FS 写读不到）。
const seedBroadcast = (m) => getRoomStore().post(PROJECT_RID, m)
// 信箱按 sid keyed（§2.1）：seedInboxNew 首参为收件会话 sid。
const seedInboxNew = (sid, m) => getMessageStore().post({ kind: 'inbox', sid, box: 'new' }, m)

// intercom-server handler 输出的**行为 / 结构**断言（非逐字钉死展示文案）：
// 报错判别类别 / 抛出，成功判行为，行格式只钉结构骨架（分隔符 `[#…→…]` / `←` / `↩#` / 字段存在），
// 措辞 prose（描述/提示/报错整句/头）随时可改、不在此守 byte——见 [[tests-assert-behavior-not-template-prose]]。
// send/status/lock 不再收 from——发方别名由服务器从 CLAUDE_CODE_SESSION_ID 解析 .self 回填；
// 故行为型用例须设 sid + registerActive(别名, sid)；"别名未就绪"用例不注册、靠 TRIES=1 快速返回 null。
beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'srvout-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID
  process.env.INTERCOM_ALIAS_TRIES = '1'
  process.env.INTERCOM_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.INTERCOM_ALIAS_TRIES
  delete process.env.INTERCOM_ALIAS_GAP_MS
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})
// 以某会话身份执行：设 sid（→resolveAlias 解析出该别名），跑完恢复。
async function asAlias(alias, sid, fn) {
  await registerActive(alias, sid)
  process.env.CLAUDE_CODE_SESSION_ID = sid
  try { return await fn() } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
}

// ── list ──
// ── list（一站式概览：同伴 + 活动锁 + 我的房间；空区块整块略）──
t('list 空态：无同伴时同伴区块走空态文案，且不渲染锁/房间区块（行为）', async () => {
  const r = await handlers.list({})
  assert.match(r, /### 在线同伴/, '恒有同伴区块（markdown ### 子标题）')
  assert.match(r, /^## /m, '顶层 markdown 标题')
  assert.ok(r.includes(noPeers()), '无同伴 → 空态文案')
  assert.ok(!r.includes('### 活动资源锁'), '无锁 → 略锁区块')
  assert.ok(!r.includes('### 我的房间'), '无 sid → 略房间区块')
})
t('list 把在线同伴逐行列出（结构：每同伴一行）', async () => {
  await registerActive('jade-owl', 's2')
  const t = await handlers.list({})
  assert.ok(t.split('\n').some((l) => l.startsWith('- ') && l.includes('jade-owl')), '应有 jade-owl 的列表行')
})

// ── status ──
t('status 别名未就绪 → 抛错', async () => {
  // 未注册 .self → resolveAlias 即返回 null（TRIES=1）。
  await assert.rejects(() => handlers.status({ text: 'x' }), /尚未就绪/)
})
t('status 成功更新', async () => {
  assert.match(await asAlias('amber-fox', 'sA', () => handlers.status({ text: 'hi' })), /已更新/)
})
t('status 过长 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.status({ text: 'x'.repeat(11) })), /过长|精简/)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS }
})

// ── query ──
t('query 空态：返回无消息', async () => {
  assert.equal(await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' })), noMessages())
})
t('query broadcast 行结构骨架（#编号 / from→to / 回复标记 / body）', async () => {
  const fresh = new Date().toISOString()
  await seedBroadcast({ id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  await seedBroadcast({ id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast' }))
  assert.match(t, /\[#234567 jade-owl→/, '广播行结构')
  assert.match(t, /↩#234567\] 回帖/, '回复标记 + body')
})
t('query inbox 渠道只出私信、用真实收件方', async () => {
  const fresh = new Date().toISOString()
  await seedBroadcast({ id: '01BCAST0000001', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '广播', reply_to: null })
  // 信箱按 sid keyed（§2.1）：viewer amber-fox 解析为 sQ → 读 inbox:sQ，故 seed 按 sQ。
  await seedInboxNew('sQ', { id: '01PRIV00000001', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '私信', reply_to: null })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox' }))
  assert.match(t, /jade-owl→amber-fox/, 'inbox 行用真实收件方')
  assert.ok(!t.includes('广播'), 'inbox 渠道不混广播')
})
t('query before/after 互斥 → 抛错', async () => {
  await assert.rejects(
    () => asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'broadcast', before: 'x', after: 'y' })),
    /before 与 after/)
})
t('query unanswered：只剩 as 未回复的求回应私信', async () => {
  const fresh = new Date().toISOString()
  // 信箱按 sid keyed（§2.1）：amber-fox→sQ 的信箱按 sQ seed；repliedRefsBy 解析 senders（jade-owl）当前 sid，
  // 故 jade-owl 须先 registerActive（建 claim jade-owl→sJ），其回复落 inbox:sJ。
  await registerActive('jade-owl', 'sJ')
  await seedInboxNew('sQ', { id: '01Q1AAAAAAAAAA', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问1', reply_to: null, expects_reply: true })
  await seedInboxNew('sQ', { id: '01Q2BBBBBBBBBB', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '问2', reply_to: null, expects_reply: true })
  await seedInboxNew('sJ', { id: '01R2CCCCCCCCCC', ts: fresh, from: 'amber-fox', to: 'jade-owl', body: '答2', reply_to: '01Q2BBBBBBBBBB' })
  const t = await asAlias('amber-fox', 'sQ', () => handlers.query({ channel: 'inbox', unanswered: true }))
  assert.match(t, /问1/, 'q1 未回 → 保留')
  assert.ok(!t.includes('问2'), 'q2 已回 → 排除')
})

// ── lock action 错误 ──
t('lock 未知 action → 抛错', async () => {
  // 未知 action 在分发层即拒，先于别名解析，无需 sid。
  await assert.rejects(() => handlers.lock({ action: 'bogus', path: 'src/auth' }), /未知 action/)
})
t('lock acquire 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.lock({ action: 'acquire', path: 'src/auth' }), /尚未就绪/)
})
t('lock release 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.lock({ action: 'release', path: 'src/auth' }), /尚未就绪/)
})
t('lock acquire 非法 path → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: '../escape' })),
    /非法锁目标|不可逃出/)
})

// ── list 的「活动资源锁」区块（原 lock_list 工具并入 list；lock_list 已移除）──
t('list 无锁时不含活动资源锁区块（行为：空块略）', async () => {
  const r = await asAlias('amber-fox', 'sA', () => handlers.list({}))
  assert.ok(!r.includes('### 活动资源锁'), '无锁 → 不渲染锁区块')
})
t('list 活动资源锁区块行骨架（- `resource` ← holder；含 note / 无 note 两支）', async () => {
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: 'src/auth', note: '改登录' }))
  const withNote = await asAlias('amber-fox', 'sA', () => handlers.list({}))
  assert.match(withNote, /### 活动资源锁/, '有锁 → 渲染锁区块（markdown ### 子标题）')
  assert.ok(withNote.split('\n').some((l) => /^- `src\/auth` ← amber-fox/.test(l)), '结构：- `resource`(行内代码) ← holder')
  assert.match(withNote, /改登录/, 'note 透传呈现')
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'release', path: 'src/auth' }))
  await asAlias('amber-fox', 'sA', () => handlers.lock({ action: 'acquire', path: 'src/db' }))
  const noNote = await asAlias('amber-fox', 'sA', () => handlers.list({}))
  assert.ok(noNote.split('\n').some((l) => /^- `src\/db` ← amber-fox/.test(l)), '无 note 行结构')
})

// ── send-core 报错（group B2）──
// 缺 from 是 send-core 自身防御契约（handler 现自动解析别名，不再经此）——直测 sendMessage 守住该抛出行为。
t('sendMessage 缺 from → 抛错（send-core 防御契约）', async () => {
  await assert.rejects(() => sendMessage({ to: 'broadcast', body: 'x' }), /缺少 from/)
})
// handler 路径：别名未就绪 → 服务器解析失败先抛（到不了 send-core 的缺 from）。
t('send 别名未就绪 → 抛错', async () => {
  await assert.rejects(() => handlers.send({ to: 'broadcast', message: 'x' }), /尚未就绪/)
})
t('send 缺 to → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ message: 'x' })), /缺少 to/)
})
t('send 消息过长 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'broadcast', message: 'x'.repeat(11) })),
      /过长|精简|拆分/)
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS }
})
t('send 广播过频 → 抛错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '60'
  try {
    await asAlias('amber-fox', 'sA', async () => {
      await handlers.send({ to: 'broadcast', message: '1' })
      await assert.rejects(() => handlers.send({ to: 'broadcast', message: '2' }), /过于频繁|请再等/)
    })
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL }
})
t('send 自发自收 → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'amber-fox', message: 'x' })),
    /自己|自发自收/)
})
t('send 目标不在线 → 抛错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'ghost', message: 'x' })),
    /不在线|不存在/)
})
