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
  // 真值来源：插件名（plugin.json）、server 段（.mcp.json mcpServers 键）、工具名（handlers 键）。
  const plugin = JSON.parse(readFileSync('.claude-plugin/plugin.json', 'utf8')).name
  const serverKey = Object.keys(JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers)
  assert.equal(serverKey.length, 1, '.mcp.json 应只有一个 MCP server')
  const expected = Object.keys(handlers)
    .map((t) => `mcp__plugin_${plugin}_${serverKey[0]}__${t}`)
    .sort()
  const text = readFileSync('skills/neighbors-coordination/SKILL.md', 'utf8')
  const m = text.match(/\nallowed-tools:\s*(.+)/)
  assert.ok(m, 'SKILL 需有 allowed-tools')
  const actual = m[1].split(',').map((s) => s.trim()).sort()
  assert.deepEqual(actual, expected, 'allowed-tools 必须恰好等于 mcp__plugin_<插件>_<server键>__<注册工具名>')
})
