import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selfProbeReady } from '../lib/messages.mjs'
import { pushSelfProbe } from '../mcp/channel-server.impl.mjs'
import { makeSelfProbeChecker } from '../mcp/channel-server.impl.mjs'
import { requestSelfProbe } from '../lib/selfprobe.mjs'
import { scanPending } from '../lib/deliver.mjs'
import { __resetStores } from '../lib/storage/index.mjs'
import { __flushRedisNamespace, __closeRedis, getRedisClient } from '../lib/storage/redis/conn.mjs'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, after } from 'node:test'

test('selfProbeReady 含唯一自检标记且为纯正向（结构，非字节锁定）', () => {
  const s = selfProbeReady()
  assert.match(s, /⟦intercom:channel-ready⟧/, '须含唯一标记供模型辨认')
  assert.match(s, /就绪|ready/i, '须表达"就绪"正向语义')
  // 窄口径：不得出现暗示"无此条则收发失败"的负向措辞
  assert.doesNotMatch(s, /否则|无法|失败|错过|收不到.*同伴|发不出/, '不得含负向推断措辞')
})

test('pushSelfProbe 发一条 claude/channel 通知，content 含自检标记', async () => {
  const sent = []
  const server = { server: { notification: (n) => { sent.push(n); return Promise.resolve() } } }
  await pushSelfProbe(server)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /⟦intercom:channel-ready⟧/)
  assert.equal(sent[0].params.meta.from, 'intercom') // meta.from 区分探针与同伴消息
  assert.equal(sent[0].params.meta.id, 'channel-ready')
})

const NS = 'test-channel-selfprobe'
let redisUp = false
try { await getRedisClient(); redisUp = true } catch { redisUp = false }
const rt = (name, fn) => test(name, { skip: redisUp ? false : 'Redis 不可达，跳过' }, fn)
const SID = 'S-chan-probe-1'
const spyServer = () => { const sent = []; return { sent, server: { notification: (n) => { sent.push(n); return Promise.resolve() } } } }

beforeEach(async () => {
  process.env.INTERCOM_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = NS
  __resetStores()
  if (redisUp) await __flushRedisNamespace()
})
after(async () => {
  if (redisUp) await __flushRedisNamespace()
  await __closeRedis()
  delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE
  __resetStores()
})

rt('无标记 → check() 不发', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await check(); assert.equal(s.sent.length, 0)
})

rt('有标记 → check() 发一次；再 check() 同标记去重（仍 1）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000)
  await check(); assert.equal(s.sent.length, 1)
  await check(); assert.equal(s.sent.length, 1, '同标记不重发')
})

rt('更大 ts 标记（模拟 /clear 重探）→ check() 再发一次（共 2）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000); await check()
  await requestSelfProbe(SID, 2000); await check()
  assert.equal(s.sent.length, 2)
})

rt('探针不落 store（scanPending 无新增未读）', async () => {
  const s = spyServer(); const check = makeSelfProbeChecker(s, SID)
  await requestSelfProbe(SID, 1000); await check()
  const { items } = await scanPending(SID)
  assert.equal(items.length, 0, '探针是纯通知、绝不建消息/未读')
})
