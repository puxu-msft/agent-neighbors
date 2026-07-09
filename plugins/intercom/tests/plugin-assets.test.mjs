import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handlers } from '../mcp/intercom-server.impl.mjs'

// 测试已随项目搬入 plugins/intercom/tests/；ROOT = dirname×2 = 插件根 plugins/intercom。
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
  const text = read(`${CORE}/skills/intercom-coordination/SKILL.md`)
  const { fm } = frontmatter(text)
  assert.match(fm, /\nname:\s*\S+/, 'skill 需有非空 name')
  assert.match(fm, /\ndescription:\s*\S+/, 'skill 需有非空 description')
  assert.doesNotMatch(fm, /disable-model-invocation:\s*true/, 'skill 不应禁用模型触发（需自动）')
  for (const tool of ['send', 'list', 'status', 'query']) {
    assert.ok(text.includes(tool), `skill 正文应提及 ${tool}`)
  }
})

test('手动命令资产合法且仅用户触发', () => {
  const text = read(`${CORE}/commands/intercom.md`)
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
  const text = read(`${CORE}/skills/intercom-coordination/SKILL.md`)
  const m = text.match(/\nallowed-tools:\s*(.+)/)
  assert.ok(m, 'SKILL 需有 allowed-tools')
  const actual = m[1].split(',').map((s) => s.trim()).sort()
  assert.deepEqual(actual, expected, 'allowed-tools 必须恰好等于 mcp__plugin_<插件>_chat__<注册工具名>')
})

test('合并后单 .mcp.json 仅含 chat（channel 推送泵已并入 chat server）', () => {
  const servers = readJson(`${CORE}/.mcp.json`).mcpServers
  assert.deepEqual(Object.keys(servers).sort(), ['chat'], '合并后唯一 MCP server 为 chat（工具 + channel 推送泵同进程）')
  assert.ok(servers.chat.args.some((a) => a.includes('intercom-server.mjs')), 'chat 指向 intercom-server.mjs 裸 bootstrap 入口')
  assert.ok(!servers.channel, 'channel server 条目已删除（推送能力由 chat 声明 claude/channel capability 承载）')
})

test('intercom plugin.json userConfig 为其 .mcp.json 所有 ${user_config} 引用的超集', () => {
  const manifest = readJson(`${CORE}/.claude-plugin/plugin.json`)
  assert.equal(manifest.name, 'intercom', '合并后唯一插件名须为 intercom')
  assert.match(manifest.description ?? '', /\S/, '插件需有非空 description')
  // .mcp.json 里以 ${user_config.KEY} 引用的键必须都在 plugin.json.userConfig 中声明。
  const mcpText = read(`${CORE}/.mcp.json`)
  const referenced = [...mcpText.matchAll(/\$\{user_config\.([A-Z_]+)\}/g)].map((m) => m[1])
  const declared = new Set(Object.keys(manifest.userConfig ?? {}))
  for (const key of referenced) {
    assert.ok(declared.has(key), `intercom plugin.json.userConfig 须声明 ${key}（被 .mcp.json 引用）`)
  }
  // channel-centric A1：投递按 wake 轴互斥分轨、无去重层 → DELIVERY_MODE 旋钮已删除（.mcp.json 不再引用它）。
  assert.ok(!referenced.includes('DELIVERY_MODE'), 'DELIVERY_MODE 已删除（wake 正交投递、无去重旋钮）')
})

test('hooks.json：A2b 已删 asyncRewake 武装（唤醒收口到 channel + lock(wait) 同步 handler）', () => {
  const hooks = readJson(`${CORE}/hooks/hooks.json`).hooks
  for (const evt of ['SessionStart', 'PostToolUse', 'Stop']) {
    const cmds = (hooks[evt] ?? []).flatMap((g) => g.hooks ?? [])
    assert.equal(cmds.filter((c) => c.asyncRewake === true).length, 0, `${evt} 不应再有 asyncRewake 命令`)
    assert.ok(!cmds.some((c) => /idle-rewake\.mjs/.test(c.command || '')), `${evt} 不应引用已删的 idle-rewake.mjs`)
  }
})

test('runtime 经 run-js.sh 包装选择（不再裸用 ${user_config.RUNTIME} 作 command；防回改 fc8d9a0 脆弱耦合）', () => {
  // 根因：CC 展开 hooks command 里的 ${user_config.RUNTIME} 时不回落 userConfig default,未设 RUNTIME 时
  // command 报 "isn't set"、四钩子全废。修复=统一经 run-js.sh 探测 runtime。本护栏钉住修复,防未来有人改回。
  assert.ok(existsSync(join(ROOT, 'scripts/run-js.sh')), 'scripts/run-js.sh 须存在（runtime 探测包装,hooks/mcp 共用）')
  const hooks = readJson(`${CORE}/hooks/hooks.json`).hooks
  const allCmds = Object.values(hooks).flat().flatMap((g) => g.hooks ?? []).map((c) => c.command || '')
  assert.ok(allCmds.length >= 5, 'hooks.json 应有 ≥5 个钩子命令')
  for (const cmd of allCmds) {
    assert.doesNotMatch(cmd, /^\$\{user_config\.RUNTIME\}/, `钩子 command 不得以 \${user_config.RUNTIME} 开头（CC 不回落 default 会全废）：${cmd}`)
    assert.match(cmd, /scripts\/run-js.sh/, `钩子 command 须经 run-js.sh 选 runtime：${cmd}`)
  }
  const chat = readJson(`${CORE}/.mcp.json`).mcpServers.chat
  assert.notEqual(chat.command, '${user_config.RUNTIME}', '.mcp.json command 不得裸用 ${user_config.RUNTIME}（node-only 机器会挂）')
  assert.ok(chat.args.some((a) => a.includes('scripts/run-js.sh')), '.mcp.json 须经 run-js.sh 选 runtime')
})

// 裸层 install-by-copy 安全性：从每个钩子入口出发计算传递 import 闭包，闭包内每个 import 必须是 node:
// 内建或解析后仍落在**插件根 plugins/intercom/ 内**的相对路径——不得逃出插件或为裸包。marketplace cache
// 整拷 plugins/intercom/，故钩子 `../lib/X` 解析到插件内 lib/ 即安全；裸包则因 cache 无 node_modules 而
// 在钩子运行期不可用（钩子零第三方：lib 唯一第三方 ulid 已 vendor，@redis/client 仅 `await import` 懒加载、非静态）。
test('钩子入口传递闭包无逃出插件/裸包静态 import（裸层自包含）', () => {
  const scriptsDir = join(ROOT, 'scripts')
  const entries = ['ensure-deps', 'on-session-start', 'on-post-tool-use', 'on-stop']
    .map((n) => join(scriptsDir, `${n}.mjs`))
  const seen = new Set()
  const offenders = []
  // redis 后端经 `await import('@redis/client')` 懒加载（可选依赖、由后端选择守卫），非裸层硬依赖 → 放行。
  // `bun` 是 runtime 内建（同 node: 内建地位，非 node_module）：bun-redis-compat shim 经 `import 'bun'` 用内置
  // Redis 客户端，仅在 bun runtime 上由 conn.mjs 动态加载（node 上走 @redis/client、绝不加载本模块）→ 放行。
  const SANCTIONED_BARE = new Set(['@redis/client', 'bun'])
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
