import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handlers } from '../mcp/neighbors-server.mjs'

function frontmatter(text) {
  assert.ok(text.startsWith('---\n'), 'frontmatter 必须以 --- 开头')
  const end = text.indexOf('\n---', 4)
  assert.ok(end > 0, 'frontmatter 必须有闭合 ---')
  return { fm: '\n' + text.slice(4, end), body: text.slice(end + 4) }
}

test('协作 skill 资产合法且自动可触发', () => {
  const text = readFileSync('skills/neighbors-coordination/SKILL.md', 'utf8')
  const { fm } = frontmatter(text)
  assert.match(fm, /\nname:\s*\S+/, 'skill 需有非空 name')
  assert.match(fm, /\ndescription:\s*\S+/, 'skill 需有非空 description')
  assert.doesNotMatch(fm, /disable-model-invocation:\s*true/, 'skill 不应禁用模型触发（需自动）')
  for (const tool of ['send', 'list', 'status', 'read']) {
    assert.ok(text.includes(tool), `skill 正文应提及 ${tool}`)
  }
})

test('手动命令资产合法且仅用户触发', () => {
  const text = readFileSync('commands/neighbors.md', 'utf8')
  const { fm } = frontmatter(text)
  assert.match(fm, /\ndescription:\s*\S+/, '命令需有非空 description')
  assert.match(fm, /\ndisable-model-invocation:\s*true(\s|$)/, '命令应 disable-model-invocation: true（布尔）')
  for (const tool of ['send', 'list', 'status', 'read']) {
    assert.ok(text.includes(tool), `命令正文应提及 ${tool}`)
  }
})

test('skill allowed-tools 与 server key + 注册工具名严格一致（防更名漂移）', () => {
  // 真值来源：插件名（plugin.json）、chat server 段（.mcp.json mcpServers.chat）、工具名（handlers 键）。
  const plugin = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8')).name
  const servers = JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers
  assert.ok(servers.chat, '.mcp.json 应有 chat server')
  const expected = Object.keys(handlers)
    .map((t) => `mcp__plugin_${plugin}_chat__${t}`)
    .sort()
  const text = readFileSync('skills/neighbors-coordination/SKILL.md', 'utf8')
  const m = text.match(/\nallowed-tools:\s*(.+)/)
  assert.ok(m, 'SKILL 需有 allowed-tools')
  const actual = m[1].split(',').map((s) => s.trim()).sort()
  assert.deepEqual(actual, expected, 'allowed-tools 必须恰好等于 mcp__plugin_<插件>_chat__<注册工具名>')
})

test('.mcp.json：channel server 指向 channel bundle，chat 仍在', () => {
  const servers = JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers
  assert.ok(servers.chat, 'chat server 应保留')
  assert.ok(servers.chat.args.some((a) => a.includes('neighbors-server.bundle.mjs')), 'chat 仍指向 neighbors bundle')
  assert.ok(servers.channel, '.mcp.json 应新增 channel server')
  assert.ok(servers.channel.args.some((a) => a.includes('channel-server.bundle.mjs')), 'channel 应指向 channel-server.bundle.mjs')
})

test('hooks.json：SessionStart 与 Stop 各含一条 asyncRewake 命令（含非空 rewakeMessage，防漂移）', () => {
  const hooks = JSON.parse(readFileSync('hooks/hooks.json', 'utf8')).hooks
  for (const evt of ['SessionStart', 'Stop']) {
    const cmds = (hooks[evt] ?? []).flatMap((g) => g.hooks ?? [])
    const rewake = cmds.filter((c) => c.asyncRewake === true)
    assert.equal(rewake.length, 1, `${evt} 应恰有一条 asyncRewake 命令`)
    assert.ok(typeof rewake[0].rewakeMessage === 'string' && rewake[0].rewakeMessage.trim(), `${evt} 的 asyncRewake 命令需有非空 rewakeMessage`)
    assert.match(rewake[0].command, /idle-rewake\.mjs/, `${evt} 的 asyncRewake 命令应指向 idle-rewake.mjs`)
  }
})
