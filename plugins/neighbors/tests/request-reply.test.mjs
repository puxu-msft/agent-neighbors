import { test, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handlers } from '../mcp/neighbors-server.impl.mjs'
import { shortRef } from '../lib/store.mjs'
import { formatMessages, hasReply } from '../lib/deliver.mjs'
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

// 读 jade-owl 新信箱（经 Redis message store，不读 FS 目录）。
const inboxNewMsgs = (alias) => getMessageStore().list({ kind: 'inbox', alias, box: 'new' })

// send 不再收 from：发方别名由服务器从 CLAUDE_CODE_SESSION_ID 解析 .self 回填。
// 故每个发送用例设对应发方 sid（sA→amber-fox、sB→jade-owl）+ registerActive 建映射。
beforeEach(async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE = NS
  delete process.env.NEIGHBORS_DIR
  delete process.env.CLAUDE_CODE_SESSION_ID          // 隔离：默认清空，各用例自设发方 sid
  delete process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE
  process.env.NEIGHBORS_ALIAS_TRIES = '1'
  process.env.NEIGHBORS_ALIAS_GAP_MS = '1'
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
afterEach(() => {
  delete process.env.CLAUDE_CODE_SESSION_ID
  delete process.env.NEIGHBORS_ALIAS_TRIES
  delete process.env.NEIGHBORS_ALIAS_GAP_MS
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = 'redis'
  delete process.env.CLAUDE_PLUGIN_OPTION_NEIGHBORS_NAMESPACE
  __resetStores()
})

t('send expects_reply（hook 默认 + sid）→ 写 .waits 自动唤醒文案（无 Bash），消息含 expects_reply', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'jade-owl', body: '帮看下 auth', expects_reply: true })
    assert.match(r, /结束本回合即可/)
    assert.doesNotMatch(r, /--reply-to|--responder|watcher-run|run_in_background/) // 无 Bash 悬空引用
    const msgs = await inboxNewMsgs('jade-owl')
    assert.equal(msgs.length, 1); assert.equal(msgs[0].expects_reply, true)
    assert.equal(await hasReply('jade-owl', 'nope'), false)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('send expects_reply（agent 模式）→ --reply-to/--responder watcher-run 指令', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'jade-owl', body: '帮看下 auth', expects_reply: true })
    assert.match(r, /--reply-to /)
    assert.match(r, /--responder jade-owl/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('send 普通（无 expects_reply）→ 返回不变、不带 expects_reply；#4：回执 id 用 shortRef', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'jade-owl', body: 'hi' })
    // 回执含解析出的发方别名（amber-fox）+ 收件方——不钉死动词措辞（受 from 注入设计、可演化）。
    assert.match(r, /amber-fox/); assert.match(r, /jade-owl/); assert.doesNotMatch(r, /--reply-to/)
    const msg = (await inboxNewMsgs('jade-owl'))[0]
    assert.equal(msg.expects_reply, undefined)
    assert.match(r, new RegExp(`id=${shortRef(msg.id)}）`)) // #4：回执用 shortRef（与显示 #编号一致）
    assert.doesNotMatch(r, new RegExp(`id=${msg.id}）`))   // 非完整 ULID
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('formatMessages 标注期待回应（中性，可不回）；A4：不含“发起方会超时自决”不恒真承诺', () => {
  const t = formatMessages([{ id: '01ABCDEF234567', ts: 't', from: 'x', to: 'amber-fox', body: 'q', reply_to: null, expects_reply: true }])
  assert.match(t, /期待回应/); assert.match(t, /可不回/)
  assert.doesNotMatch(t, /超时自决|发起方会/) // A4：删收件方看不到、不恒真的发起方行为承诺
})
t('send 广播 expects_reply（hook 默认 + sid）→ 自动唤醒文案无 Bash', async () => {
  await registerActive('amber-fox', 'sA')
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'broadcast', body: '谁熟悉 auth?', expects_reply: true })
    assert.match(r, /结束本回合即可/); assert.doesNotMatch(r, /--reply-to|--responder/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
t('send 广播 expects_reply（agent 模式）→ 武装指令含 --reply-to 无 --responder', async () => {
  await registerActive('amber-fox', 'sA')
  process.env.CLAUDE_PLUGIN_OPTION_IDLE_WAKE_MODE = 'agent'
  process.env.CLAUDE_CODE_SESSION_ID = 'sA'
  try {
    const r = await handlers.send({ to: 'broadcast', body: '谁熟悉 auth?', expects_reply: true })
    assert.match(r, /--reply-to /); assert.doesNotMatch(r, /--responder/)
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
})
// #1 回归：agent 只见 shortRef 并 thread 短 ref 进 reply_to，而 watcher 武装传入完整 ULID reqId。
// 修前 hasReply 全等比较（6 位 ≠ 26 位）永不命中，broadcast 期待回应（无 responder 兜底）必 timeout。
// 修后两侧归一到 shortRef → 命中。本测试钉死短-vs-全场景；写成 ≤6 字符全等则修前也会过，无回归价值。
t('#1 死角回归：reply_to 存 shortRef、reqId 为完整 ULID 时 hasReply 命中', async () => {
  await registerActive('amber-fox', 'sA'); await registerActive('jade-owl', 'sB')
  const fullId = '01ABCDEFGHJKMNPQRSTVWXYZ12' // 26 位完整 ULID 形态；shortRef → 末 6 位
  // 回复方（jade-owl）只见 shortRef，把短 ref 线程化进 reply_to
  process.env.CLAUDE_CODE_SESSION_ID = 'sB'
  try {
    await handlers.send({ to: 'amber-fox', body: 're', reply_to: shortRef(fullId) })
  } finally { delete process.env.CLAUDE_CODE_SESSION_ID }
  assert.equal(await hasReply('amber-fox', fullId), true) // broadcast 场景同样仅靠 hasReply 命中（无 responder）
  // 反例：不同 shortRef 的 reqId 不误配
  assert.equal(await hasReply('amber-fox', '01ZZZZZZZZZZZZZZZZZZZ000000'), false)
})
