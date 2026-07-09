import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selfProbeReady } from '../lib/messages.mjs'
import { pushSelfProbe } from '../mcp/channel-server.impl.mjs'

test('selfProbeReady 含唯一自检标记且为纯正向（结构，非字节锁定）', () => {
  const s = selfProbeReady()
  assert.match(s, /⟦intercom:channel-ready⟧/, '须含唯一标记供模型辨认')
  assert.match(s, /就绪|ready/i, '须表达"就绪"正向语义')
  // 窄口径：不得出现暗示"无此条则收发失败"的负向措辞
  assert.doesNotMatch(s, /无法收发|收不到.*同伴|发不出/, '不得含负向推断措辞')
})

test('pushSelfProbe 发一条 claude/channel 通知，content 含自检标记', async () => {
  const sent = []
  const server = { server: { notification: (n) => { sent.push(n); return Promise.resolve() } } }
  await pushSelfProbe(server)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, 'notifications/claude/channel')
  assert.match(sent[0].params.content, /⟦intercom:channel-ready⟧/)
})
