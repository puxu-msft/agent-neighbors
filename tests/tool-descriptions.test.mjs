import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../plugins/neighbors/mcp/neighbors-server.bundle.mjs'
import { buildChannelServer } from '../plugins/neighbors-channel/mcp/channel-server.bundle.mjs'

// 工具描述 byte-pin：descriptions 此前无任何测试覆盖（plugin-assets 只查 handlers 键），
// 故单点化进 messages.mjs 时 test 套件不是 byte-oracle。本测试逐字钉死注册到 MCP 协议的描述，
// 作为提取的独立 oracle（提取前跑=验证抄录无误；提取后跑=验证 byte 不变），并令描述今后可防漂移。
const CHAT_DESC = {
  send: '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。若确需对方回应，设 expects_reply=true（消息会标注“期待回应”；对方无相关信息时可不回，发起方超时自决）。广播默认不打断 idle 会话（避免惊群）；若这条广播确需立即唤醒全体 idle 接收方，设 wake=true（私信始终唤醒、无需 wake）。',
  list: '列出当前在线的邻居（含你自己）、各自正在做什么、以及状态新鲜度（如“5 分钟前”，便于判断状态是否已过时）。呈现给用户时排除你自己。',
  status: '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。',
  read: '手动查看最近消息（不影响自动投递）：默认 channel="all" 合并广播与你自己的信箱；channel 可限定 "broadcast" 或 "inbox"。as 填你的别名以读取私信（inbox）。',
  lock: '认领/释放资源区段（路径前缀，advisory 协作锁）。op="acquire" 认领（被占且 wait=true 时返回“武装等待”指令）；op="release" 释放（仅持有者可）。from 必填本会话别名。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入该区段。查看活动锁用只读 lock_list。',
  lock_list: '列出当前所有活动的资源区段锁及其持有者与状态。',
}
const CHANNEL_DESC = {
  reply: '回复邻居消息。to 填邻居别名或 "broadcast"；body 内容；可选 reply_to 填被回消息的 #编号。你的别名由服务器自动注入。广播默认不唤醒 idle 会话（防惊群）；确需唤醒设 wake=true。',
}

async function toolDescriptions(buildFn) {
  const server = buildFn()
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 't', version: '0' })
  await Promise.all([server.connect(st), client.connect(ct)])
  const { tools } = await client.listTools()
  await client.close()
  return Object.fromEntries(tools.map((t) => [t.name, t.description]))
}

test('chat 工具描述 byte-pinned（messages.mjs 单点化的 oracle）', async () => {
  const d = await toolDescriptions(buildServer)
  for (const [name, want] of Object.entries(CHAT_DESC)) assert.equal(d[name], want, `${name} 描述漂移`)
})
test('channel reply 描述 byte-pinned', async () => {
  const d = await toolDescriptions(buildChannelServer)
  for (const [name, want] of Object.entries(CHANNEL_DESC)) assert.equal(d[name], want, `${name} 描述漂移`)
})
