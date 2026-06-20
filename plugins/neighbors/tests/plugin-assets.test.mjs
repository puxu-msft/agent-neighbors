import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handlers } from '../mcp/neighbors-server.impl.mjs'

// 测试已随项目搬入 plugins/neighbors/tests/；ROOT = dirname×2 = 插件根 plugins/neighbors。
// 资产直接挂在 ROOT 下（skills/、commands/、.mcp.json…），故 CORE 退化为 '.'。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const readJson = (p) => JSON.parse(read(p))

const CORE = '.'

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
  for (const tool of ['send', 'list', 'status', 'query']) {
    assert.ok(text.includes(tool), `skill 正文应提及 ${tool}`)
  }
})

test('手动命令资产合法且仅用户触发', () => {
  const text = read(`${CORE}/commands/neighbors.md`)
  const { fm } = frontmatter(text)
  assert.match(fm, /\ndescription:\s*\S+/, '命令需有非空 description')
  assert.match(fm, /\ndisable-model-invocation:\s*true(\s|$)/, '命令应 disable-model-invocation: true（布尔）')
  for (const tool of ['send', 'list', 'status', 'query']) {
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

test('合并后单 .mcp.json 含 chat + channel（两 server 同插件）', () => {
  const servers = readJson(`${CORE}/.mcp.json`).mcpServers
  assert.deepEqual(Object.keys(servers).sort(), ['channel', 'chat'], '合并插件暴露 chat + channel 两 server')
  assert.ok(servers.chat.args.some((a) => a.includes('neighbors-server.mjs')), 'chat 指向 neighbors-server.mjs 裸 bootstrap 入口')
  assert.ok(servers.channel.args.some((a) => a.includes('channel-server.mjs')), 'channel 指向 channel-server.mjs 裸 bootstrap 入口')
})

test('neighbors plugin.json userConfig 为其 .mcp.json 所有 ${user_config} 引用的超集', () => {
  const manifest = readJson(`${CORE}/.claude-plugin/plugin.json`)
  assert.equal(manifest.name, 'neighbors', '合并后唯一插件名须为 neighbors')
  assert.match(manifest.description ?? '', /\S/, '插件需有非空 description')
  // .mcp.json 里以 ${user_config.KEY} 引用的键必须都在 plugin.json.userConfig 中声明。
  const mcpText = read(`${CORE}/.mcp.json`)
  const referenced = [...mcpText.matchAll(/\$\{user_config\.([A-Z_]+)\}/g)].map((m) => m[1])
  const declared = new Set(Object.keys(manifest.userConfig ?? {}))
  for (const key of referenced) {
    assert.ok(declared.has(key), `neighbors plugin.json.userConfig 须声明 ${key}（被 .mcp.json 引用）`)
  }
  // channel-centric A1：投递按 wake 轴互斥分轨、无去重层 → DELIVERY_MODE 旋钮已删除（.mcp.json 不再引用它）。
  assert.ok(!referenced.includes('DELIVERY_MODE'), 'DELIVERY_MODE 已删除（wake 正交投递、无去重旋钮）')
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

// 裸层 install-by-copy 安全性：从每个钩子入口出发计算传递 import 闭包，闭包内每个 import 必须是 node:
// 内建或解析后仍落在**插件根 plugins/neighbors/ 内**的相对路径——不得逃出插件或为裸包。marketplace cache
// 整拷 plugins/neighbors/，故钩子 `../lib/X` 解析到插件内 lib/ 即安全；裸包则因 cache 无 node_modules 而
// 在钩子运行期不可用（钩子零第三方：lib 唯一第三方 ulid 已 vendor，redis 仅 `await import` 懒加载、非静态）。
test('钩子入口传递闭包无逃出插件/裸包静态 import（裸层自包含）', () => {
  const scriptsDir = join(ROOT, 'scripts')
  const entries = ['ensure-deps', 'on-session-start', 'on-post-tool-use', 'on-stop', 'watcher-run', 'idle-rewake']
    .map((n) => join(scriptsDir, `${n}.mjs`))
  const seen = new Set()
  const offenders = []
  // redis 后端经 `await import('redis')` 懒加载（可选依赖、由后端选择守卫），非裸层硬依赖 → 放行。
  const SANCTIONED_BARE = new Set(['redis'])
  // 三种 import 形式都查，防 side-effect `import 'x'` 与动态 `import('x')` 绕过守卫：
  //   静态 `import … from 'spec'` / 副作用 `import 'spec'` → 组1；动态 `import('spec')`/`await import('spec')` → 组2。
  const IMPORT_RE = /(?:from\s*|import\s*)['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2]
      if (spec.startsWith('node:')) continue
      if (spec.startsWith('.')) {
        const resolved = join(dirname(file), spec)
        const relToPlugin = relative(ROOT, resolved)
        if (relToPlugin.startsWith('..') || isAbsolute(relToPlugin)) {
          offenders.push(`${file}: ${spec}（解析后逃出插件根）`); continue
        }
        // 仅递归存在的相对文件（动态 import 的相对路径可能运行时拼接/可选）。
        if (existsSync(resolved)) visit(resolved)
        continue
      }
      if (SANCTIONED_BARE.has(spec)) continue
      offenders.push(`${file}: ${spec}（裸包，裸层不可用）`)
    }
  }
  entries.forEach(visit)
  assert.deepEqual(offenders, [], `裸层闭包不得有逃出插件/裸包 import：\n${offenders.join('\n')}`)
  assert.ok(seen.size >= entries.length, '闭包至少应含全部入口')
})
