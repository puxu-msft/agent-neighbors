import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handlers } from '../plugins/neighbors/mcp/neighbors-server.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const readJson = (p) => JSON.parse(read(p))

const CORE = 'plugins/neighbors'
const CHANNEL = 'plugins/neighbors-channel'

function frontmatter(text) {
  assert.ok(text.startsWith('---\n'), 'frontmatter 必须以 --- 开头')
  const end = text.indexOf('\n---', 4)
  assert.ok(end > 0, 'frontmatter 必须有闭合 ---')
  return { fm: '\n' + text.slice(4, end), body: text.slice(end + 4) }
}

test('协作 skill 资产合法且自动可触发', () => {
  const text = read(`${CORE}/skills/neighbors-coordination/SKILL.md`)
  const { fm } = frontmatter(text)
  assert.match(fm, /\nname:\s*\S+/, 'skill 需有非空 name')
  assert.match(fm, /\ndescription:\s*\S+/, 'skill 需有非空 description')
  assert.doesNotMatch(fm, /disable-model-invocation:\s*true/, 'skill 不应禁用模型触发（需自动）')
  for (const tool of ['send', 'list', 'status', 'read']) {
    assert.ok(text.includes(tool), `skill 正文应提及 ${tool}`)
  }
})

test('手动命令资产合法且仅用户触发', () => {
  const text = read(`${CORE}/commands/neighbors.md`)
  const { fm } = frontmatter(text)
  assert.match(fm, /\ndescription:\s*\S+/, '命令需有非空 description')
  assert.match(fm, /\ndisable-model-invocation:\s*true(\s|$)/, '命令应 disable-model-invocation: true（布尔）')
  for (const tool of ['send', 'list', 'status', 'read']) {
    assert.ok(text.includes(tool), `命令正文应提及 ${tool}`)
  }
})

test('skill allowed-tools 与 server key + 注册工具名严格一致（防更名漂移）', () => {
  // 真值来源：核心插件名（plugin.json）、chat server 段（.mcp.json mcpServers.chat）、工具名（handlers 键）。
  const plugin = readJson(`${CORE}/.claude-plugin/plugin.json`).name
  const servers = readJson(`${CORE}/.mcp.json`).mcpServers
  assert.ok(servers.chat, '核心 .mcp.json 应有 chat server')
  const expected = Object.keys(handlers)
    .map((t) => `mcp__plugin_${plugin}_chat__${t}`)
    .sort()
  const text = read(`${CORE}/skills/neighbors-coordination/SKILL.md`)
  const m = text.match(/\nallowed-tools:\s*(.+)/)
  assert.ok(m, 'SKILL 需有 allowed-tools')
  const actual = m[1].split(',').map((s) => s.trim()).sort()
  assert.deepEqual(actual, expected, 'allowed-tools 必须恰好等于 mcp__plugin_<插件>_chat__<注册工具名>')
})

test('核心 .mcp.json 仅含 chat；channel 插件 .mcp.json 仅含 channel（双插件边界）', () => {
  const core = readJson(`${CORE}/.mcp.json`).mcpServers
  assert.deepEqual(Object.keys(core).sort(), ['chat'], '核心插件只暴露 chat server')
  assert.ok(core.chat.args.some((a) => a.includes('neighbors-server.bundle.mjs')), 'chat 指向 neighbors bundle')

  const chan = readJson(`${CHANNEL}/.mcp.json`).mcpServers
  assert.deepEqual(Object.keys(chan).sort(), ['channel'], 'channel 插件只暴露 channel server')
  assert.ok(chan.channel.args.some((a) => a.includes('channel-server.bundle.mjs')), 'channel 指向 channel-server bundle')
})

test('channel 插件 plugin.json 命名正确且 userConfig 为其 .mcp.json 引用的子集', () => {
  const manifest = readJson(`${CHANNEL}/.claude-plugin/plugin.json`)
  assert.equal(manifest.name, 'neighbors-channel', 'channel 插件名须为 neighbors-channel')
  assert.match(manifest.description ?? '', /\S/, 'channel 插件需有非空 description')
  // .mcp.json 里以 ${user_config.KEY} 引用的键必须都在 plugin.json.userConfig 中声明。
  const mcpText = read(`${CHANNEL}/.mcp.json`)
  const referenced = [...mcpText.matchAll(/\$\{user_config\.([A-Z_]+)\}/g)].map((m) => m[1])
  const declared = new Set(Object.keys(manifest.userConfig ?? {}))
  for (const key of referenced) {
    assert.ok(declared.has(key), `channel plugin.json.userConfig 须声明 ${key}（被 .mcp.json 引用）`)
  }
})

test('hooks.json：SessionStart 与 Stop 各含一条 asyncRewake 命令（含非空 rewakeMessage，防漂移）', () => {
  const hooks = readJson(`${CORE}/hooks/hooks.json`).hooks
  for (const evt of ['SessionStart', 'Stop']) {
    const cmds = (hooks[evt] ?? []).flatMap((g) => g.hooks ?? [])
    const rewake = cmds.filter((c) => c.asyncRewake === true)
    assert.equal(rewake.length, 1, `${evt} 应恰有一条 asyncRewake 命令`)
    assert.ok(typeof rewake[0].rewakeMessage === 'string' && rewake[0].rewakeMessage.trim(), `${evt} 的 asyncRewake 命令需有非空 rewakeMessage`)
    assert.match(rewake[0].command, /idle-rewake\.mjs/, `${evt} 的 asyncRewake 命令应指向 idle-rewake.mjs`)
  }
})

// 裸层 install-by-copy 安全性：从每个钩子/守望入口出发计算传递 import 闭包，
// 闭包内每个 import 必须是 node: 内建或解析后仍落在 scripts/ 树内的相对路径——不得逃出 scripts/
// 或为裸包，否则随插件复制安装时会找不到模块。（注：common/lib 镜像里有未被钩子加载的文件如
// ulid.mjs/send-core.mjs，它们只服务于已打包的 MCP server，故按闭包而非整目录扫描。storage/
// 子树内部用 ../ 引用同树文件，解析后仍在 scripts/lib 内，故安全。）
test('钩子入口传递闭包无跨目录/裸包 import（裸层自包含）', () => {
  const scriptsDir = join(ROOT, CORE, 'scripts')
  const entries = ['on-session-start', 'on-post-tool-use', 'on-stop', 'watcher-run', 'idle-rewake']
    .map((n) => join(scriptsDir, `${n}.mjs`))
  const seen = new Set()
  const offenders = []
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1]
      if (spec.startsWith('node:')) continue
      if (spec.startsWith('.')) {
        const resolved = join(dirname(file), spec)
        const relToScripts = relative(scriptsDir, resolved)
        if (relToScripts.startsWith('..') || isAbsolute(relToScripts)) {
          offenders.push(`${file}: ${spec}（解析后逃出 scripts/ 树）`); continue
        }
        visit(resolved)
        continue
      }
      offenders.push(`${file}: ${spec}（裸包，裸层不可用）`)
    }
  }
  entries.forEach(visit)
  assert.deepEqual(offenders, [], `裸层闭包不得有跨目录/裸包 import：\n${offenders.join('\n')}`)
  assert.ok(seen.size >= entries.length, '闭包至少应含全部入口')
})
