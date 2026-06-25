import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/intercom-server.impl.mjs'
import { shortRef } from '../lib/store.mjs'
import { formatMessages } from '../lib/deliver.mjs'
import { getMessageStore, __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { registerActive } from './helpers.mjs'

// 独立 namespace：Redis 单后端下，同进程跑共享同一 DB，靠各自前缀隔离键空间；
// 每个测试前 flush 本前缀，避免消息/存活态跨测试、跨文件互相污染。
const NS = 'test-request-reply'

let redisUp = false
try {
  await getRedisClient()
  redisUp = true
} catch {
  redisUp = false
}
const skipReason = redisUp ? false : 'Redis 不可达，跳过'
const t = (name, fn) => test(name, { skip: skipReason }, fn)

// 读某会话新信箱（经 Redis message store，按 sid keyed，§2.1）。
const inboxNewMsgs = (sid) => getMessageStore().list({ kind: 'inbox', sid, box: 'new' })

// send 不再收 from：发方别名由服务器从 CLAUDE_CODE_SESSION_ID 解析 .self 回填。
// 故每个发送用例设对应发方 sid（sA→amber-fox、sB→jade-owl）+ registerActive 建映射。
beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  delete process.env.INTERCOM_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID          // 隔离：默认清空，各用例自设发方 sid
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

// §8.1 reply 消解：expects_reply 仅线程化标记——send 发完即返回 base（无等待机械、无 Bash 悬空引用），
// 消息体携 expects_reply=true；回复作为普通消息按其 wake 经 channel/钩子自然到达。
t('send expects_reply → 仅线程化：返回不带等待机械文案；消息含 expects_reply', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'jade-owl', message: '帮看下 auth', expects_reply: true })
    // 无任何等待/武装机械引用（end-turn 模型下回合自然结束）。
    assert.doesNotMatch(r, /--reply-to|--responder|watcher-run|run_in_background|结束本回合即可|自动唤醒/)
    const msgs = await inboxNewMsgs('sB')
    assert.equal(msgs.length, 1); assert.equal(msgs[0].expects_reply, true)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('send to 接受 sid / @ 前缀（身份输入）：投递到该会话信箱', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'sB', message: 'by-sid' }) // to=对端 sid → 投到 jade-owl(sB) 信箱
    assert.match(r, /jade-owl/, '回执展示解析出的别名')
    const m1 = await inboxNewMsgs('sB'); assert.equal(m1.length, 1); assert.equal(m1[0].body, 'by-sid')
    await handlers.send({ to: '@jade-owl', message: 'by-at' }) // to=@别名 → 剥 @ 等价
    assert.equal((await inboxNewMsgs('sB')).length, 2)
    await assert.rejects(handlers.send({ to: 'sA', message: 'self' }), /不能是你自己|自发自收/) // to=自己 sid → 禁自发自收
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('query as 接受 sid / @ 前缀（身份输入）；未知身份报错', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    await handlers.send({ to: 'jade-owl', message: 'for-jade' })
    assert.match(await handlers.query({ channel: 'inbox', as: 'sB' }), /for-jade/, 'as=sid → 看该会话信箱')
    assert.match(await handlers.query({ channel: 'inbox', as: '@jade-owl' }), /for-jade/, 'as=@别名 等价')
    await assert.rejects(handlers.query({ channel: 'inbox', as: 'ghost' }), /未知身份/) // 未知身份 → 报错
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('send 普通（无 expects_reply）→ 不带 expects_reply；#4：回执 id 用 shortRef', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'jade-owl', message: 'hi' })
    // 回执含解析出的发方别名（amber-fox）+ 收件方——不钉死动词措辞（受 from 注入设计、可演化）。
    assert.match(r, /amber-fox/); assert.match(r, /jade-owl/)
    const msg = (await inboxNewMsgs('sB'))[0]
    assert.equal(msg.expects_reply, undefined)
    assert.match(r, new RegExp(`id=${shortRef(msg.id)}）`)) // #4：回执用 shortRef（与显示 #编号一致）
    assert.doesNotMatch(r, new RegExp(`id=${msg.id}）`))   // 非完整 ULID
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('formatMessages 标注期待回应（中性，可不回）；A4：不含“发起方会超时自决”不恒真承诺', () => {
  const txt = formatMessages([{ id: '01ABCDEF234567', ts: 't', from: 'x', to: 'amber-fox', body: 'q', reply_to: null, expects_reply: true }])
  assert.match(txt, /期待回应/); assert.match(txt, /可不回/)
  assert.doesNotMatch(txt, /超时自决|发起方会/) // A4：删收件方看不到、不恒真的发起方行为承诺
})
t('send 广播 expects_reply → 仅线程化，无等待机械文案', async () => {
  await registerActive('amber-fox', 'sA')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'broadcast', message: '谁熟悉 auth?', expects_reply: true })
    assert.doesNotMatch(r, /--reply-to|--responder|watcher-run|结束本回合即可|自动唤醒/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
// reply_to 线程化：回复方只见 shortRef，把短 ref 写入 reply_to；消息按其流投递、shortRef 显示（§8.1 F1）。
t('reply_to 线程化：回复方写 shortRef 进 reply_to，消息落入发起方信箱并带 reply_to', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const fullId = '01ABCDEFGHJKMNPQRSTVWXYZ12' // 26 位完整 ULID 形态；shortRef → 末 6 位
  process.env.CLAUDE_CODE_SESSION_ID = 'sB'
  try {
    await handlers.send({ to: 'amber-fox', message: 're', reply_to: shortRef(fullId) })
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
  const msg = (await inboxNewMsgs('sA'))[0]
  assert.equal(msg.from, 'jade-owl')
  assert.equal(msg.reply_to, shortRef(fullId)) // 线程化短 ref 原样保留
})
