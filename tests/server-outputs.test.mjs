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

// neighbors-server handler 输出 byte-pin（group C2 的独立 oracle）：
// list/status/read/lock_list/lock-op 的报错与静态文案逐字 assert.equal，含时间锚点的行格式钉死静态骨架。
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
test('list 空态 byte-pinned', async () => {
  assert.equal(await handlers.list({}), '当前没有其他在线邻居。')
})
test('list 无状态邻居行 + 在线邻居头 byte-pinned', async () => {
  await registerActive('jade-owl', 's2')
  const t = await handlers.list({})
  assert.ok(t.includes('在线邻居：\n- '), '在线邻居头 byte')
  assert.ok(t.split('\n').includes('- jade-owl：（无任务简述）'), '无状态行 byte')
})

// ── status ──
test('status 别名未就绪 → byte-pinned 报错', async () => {
  // 未注册 .self → resolveAlias 即返回 null（TRIES=1）。
  await assert.rejects(() => handlers.status({ text: 'x' }),
    (e) => /尚未就绪/.test(e.message))
})
test('status 成功返回 byte-pinned', async () => {
  assert.equal(await asAlias('amber-fox', 'sA', () => handlers.status({ text: 'hi' })), '已更新 amber-fox 的任务简述。')
})
test('status 过长 → byte-pinned 报错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.status({ text: 'x'.repeat(11) })),
      (e) => e.message === '状态过长（11>10 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。')
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_STATUS_MAX_CHARS }
})

// ── read ──
test('read 空态 byte-pinned', async () => {
  assert.equal(await handlers.read({}), '没有消息。')
})
test('read 行格式骨架 byte-pinned（广播 + 真实 to + 回复标记）', async () => {
  ensureInbox('amber-fox')
  const fresh = new Date().toISOString()
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEF234567', ts: fresh, from: 'jade-owl', to: 'broadcast', body: '原帖', reply_to: null })
  writeMessage(broadcastDir(), broadcastTmpDir(), { id: '01ABCDEFZZ9999', ts: fresh, from: 'amber-fox', to: 'broadcast', body: '回帖', reply_to: '01ABCDEF234567' })
  writeMessage(inboxNew('amber-fox'), inboxTmp('amber-fox'), { id: '01ABCDEFPRIV01', ts: fresh, from: 'jade-owl', to: 'amber-fox', body: '私信', reply_to: null })
  const t = await handlers.read({ as: 'amber-fox' })
  assert.ok(t.includes('[#234567 jade-owl→广播 · '), '广播行前缀骨架 byte')
  assert.ok(t.includes(' ↩#234567] 回帖'), '回复标记 + 行尾 + body byte')
  assert.ok(t.includes('jade-owl→amber-fox · '), '真实 to（私信）byte')
})

// ── lock op 错误 ──
test('lock 未知 op → byte-pinned 报错', async () => {
  // 未知 op 在分发层即拒，先于别名解析，无需 sid。
  await assert.rejects(() => handlers.lock({ op: 'bogus', resource: 'src/auth' }),
    (e) => e.message === '未知 op="bogus"：用 "acquire" 或 "release"（查看活动锁用只读 lock_list）。')
})
test('lock acquire 别名未就绪 → byte-pinned 报错', async () => {
  await assert.rejects(() => handlers.lock({ op: 'acquire', resource: 'src/auth' }),
    (e) => /尚未就绪/.test(e.message))
})
test('lock release 别名未就绪 → byte-pinned 报错', async () => {
  await assert.rejects(() => handlers.lock({ op: 'release', resource: 'src/auth' }),
    (e) => /尚未就绪/.test(e.message))
})
test('lock acquire 非法 resource → byte-pinned 报错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.lock({ op: 'acquire', resource: '../escape' })),
    (e) => e.message === '非法 resource：resource 不可逃出仓库')
})

// ── lock_list ──
test('lock_list 空态 byte-pinned', async () => {
  assert.equal(await handlers.lock_list(), '当前没有活动的资源锁。')
})
test('lock_list 行格式 + 活动资源锁头 byte-pinned（有 note / 无 note 两支）', async () => {
  await asAlias('amber-fox', 'sA', () => handlers.lock({ op: 'acquire', resource: 'src/auth', note: '改登录' }))
  const withNote = await handlers.lock_list()
  assert.ok(withNote.includes('活动资源锁：\n- '), '活动资源锁头 byte')
  assert.ok(withNote.split('\n').includes('- src/auth ← amber-fox（ENGAGED；改登录）'), '有 note 行 byte')
  await asAlias('amber-fox', 'sA', () => handlers.lock({ op: 'release', resource: 'src/auth' }))
  await asAlias('amber-fox', 'sA', () => handlers.lock({ op: 'acquire', resource: 'src/db' }))
  const noNote = await handlers.lock_list()
  assert.ok(noNote.split('\n').includes('- src/db ← amber-fox（ENGAGED）'), '无 note 行 byte')
})

// ── send-core 报错（group B2）──
// 缺 from 是 send-core 自身防御契约（handler 现自动解析别名，不再经此）——直测 sendMessage 守住该 byte。
test('sendMessage 缺 from → byte-pinned 报错（send-core 防御契约）', async () => {
  await assert.rejects(() => sendMessage({ to: 'broadcast', body: 'x' }),
    (e) => e.message === '缺少 from：请填入你在 SessionStart 收到的本会话别名。')
})
// handler 路径：别名未就绪 → 服务器解析失败先抛（到不了 send-core 的缺 from）。
test('send 别名未就绪 → byte-pinned 报错', async () => {
  await assert.rejects(() => handlers.send({ to: 'broadcast', body: 'x' }),
    (e) => /尚未就绪/.test(e.message))
})
test('send 缺 to → byte-pinned 报错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ body: 'x' })),
    (e) => e.message === '缺少 to：填 "broadcast" 或某邻居别名。')
})
test('send 消息过长 → byte-pinned 报错', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS = '10'
  try {
    await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'broadcast', body: 'x'.repeat(11) })),
      (e) => e.message === '消息过长（11>10 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。')
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_MESSAGE_MAX_CHARS }
})
test('send 广播过频 → 静态骨架 byte-pinned（${wait} 动态）', async () => {
  process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL = '60'
  try {
    await asAlias('amber-fox', 'sA', async () => {
      await handlers.send({ to: 'broadcast', body: '1' })
      await assert.rejects(() => handlers.send({ to: 'broadcast', body: '2' }),
        (e) => e.message.startsWith('广播过于频繁：请再等约 ')
          && e.message.includes('s（已设 60s 最小间隔）；紧急可改用点对点。'))
    })
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_BROADCAST_MIN_INTERVAL }
})
test('send 自发自收 → byte-pinned 报错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'amber-fox', body: 'x' })),
    (e) => e.message === 'to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。')
})
test('send 目标不在线 → byte-pinned 报错', async () => {
  await assert.rejects(() => asAlias('amber-fox', 'sA', () => handlers.send({ to: 'ghost', body: 'x' })),
    (e) => e.message === '目标邻居 "ghost" 不在线或不存在；先用 list 查看。')
})
