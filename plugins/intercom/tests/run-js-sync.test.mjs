// 跨插件不变量:每个采纳 run-js.sh 的插件,其 scripts/run-js.sh 必须与仓库根 canonical 逐字节相同。
// canonical(scripts/canonical-run-js.sh)是共享包装的唯一真源;每个 marketplace 插件自包含、安装时只拷
// 本插件目录,故不能引用 canonical、须各带一份**拷贝**。此测试同时守三件事:
//   ① 缺失:凡 hooks.json/.mcp.json 引用 run-js.sh 的插件,若缺 scripts/run-js.sh → readFileSync 抛 → 红;
//   ② 漂移:某插件的 run-js.sh ≠ canonical → 红(与 canonical 比,不只是插件间互比,故「两插件同错」也抓得到);
//   ③ plugin-agnostic:run-js.sh 不含任何具体插件名/标签(才能跨插件 byte-identical)。
// 它是仓库级不变量,恰好住在 CI 唯一跑的 intercom 测试套件里(checkout 全仓,可读兄弟插件 + 仓库根)。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url)) // plugins/intercom/tests/ → 仓库根
const PLUGINS_DIR = join(REPO_ROOT, 'plugins')
const CANONICAL = join(REPO_ROOT, 'scripts', 'canonical-run-js.sh')

// 某插件的 hooks.json / .mcp.json 是否引用了 run-js.sh(= 采纳了共享包装)。
function adoptsRunJs(dir) {
  for (const rel of ['hooks/hooks.json', '.mcp.json']) {
    const p = join(dir, rel)
    if (existsSync(p) && readFileSync(p, 'utf8').includes('/scripts/run-js.sh')) return true
  }
  return false
}

test('canonical run-js.sh 存在且是 bash 包装真源', () => {
  assert.ok(existsSync(CANONICAL), 'scripts/canonical-run-js.sh 应存在(共享包装唯一真源)')
  const text = readFileSync(CANONICAL, 'utf8')
  assert.match(text, /#!\/usr\/bin\/env bash/, 'canonical 须 bash shebang(用 shopt execfail)')
  assert.match(text, /shopt -s execfail/, 'canonical 须 shopt -s execfail(present-but-unrunnable 穿透)')
  assert.match(text, /CC_PLUGIN_RUNTIME/, 'canonical 须用共享 override env CC_PLUGIN_RUNTIME')
})

test('凡采纳 run-js.sh 的插件都自带一份、且与 canonical 逐字节相同(缺失/漂移即红)', () => {
  const canon = readFileSync(CANONICAL) // Buffer
  let adopters = 0
  for (const name of readdirSync(PLUGINS_DIR)) {
    const dir = join(PLUGINS_DIR, name)
    if (!adoptsRunJs(dir)) continue
    adopters++
    const copy = join(dir, 'scripts', 'run-js.sh')
    // 缺失 → readFileSync 抛(→红);漂移 → equals false(→红)。
    assert.ok(existsSync(copy), `${name} 的 hooks/mcp 引用了 run-js.sh 但缺 scripts/run-js.sh`)
    assert.ok(readFileSync(copy).equals(canon), `${name}/scripts/run-js.sh 与 canonical 漂移——改一处须同步 canonical + 所有拷贝`)
  }
  assert.ok(adopters >= 1, '至少应有一个插件采纳 run-js.sh(intercom)')
})

test('run-js.sh(canonical + 各拷贝)是 plugin-agnostic(不含具体插件名,才能 byte-identical)', () => {
  const files = [CANONICAL]
  for (const name of readdirSync(PLUGINS_DIR)) {
    const p = join(PLUGINS_DIR, name, 'scripts', 'run-js.sh')
    if (existsSync(p)) files.push(p)
  }
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    assert.doesNotMatch(text, /INTERCOM_RUNTIME|CODEX_RUNTIME|\[intercom\]|\[codex/i,
      `${f} 含插件专属文本,会破坏跨插件 byte-identical`)
  }
})

// 跨插件防回改护栏(复审 I-2):**任何**插件的 hooks.json/.mcp.json command 都不得裸用 `${user_config.RUNTIME}`
// 作 runtime——那正是致钩子全废的根因。intercom 由 plugin-assets 护栏钉住,但 codex-subagent 无 tests 目录、
// CI 只跑 intercom;若有人把 codex 配置回退成裸 `${user_config.RUNTIME}`,drift 测试的 adoptsRunJs 门会让它
// 静默移出检查。此处遍历**所有**插件、直接禁裸用,把回退面全仓钉死(covers 无自测的插件)。
test('任何插件的 hooks/mcp command 都不得裸用 ${user_config.RUNTIME}(全仓防回改)', () => {
  const BARE = '${user_config.RUNTIME}'
  for (const name of readdirSync(PLUGINS_DIR)) {
    const dir = join(PLUGINS_DIR, name)
    const hooksPath = join(dir, 'hooks', 'hooks.json')
    if (existsSync(hooksPath)) {
      const hooks = JSON.parse(readFileSync(hooksPath, 'utf8')).hooks || {}
      for (const cmd of Object.values(hooks).flat().flatMap((g) => g.hooks ?? []).map((c) => c.command || '')) {
        assert.doesNotMatch(cmd, /^\$\{user_config\.RUNTIME\}/,
          `${name} hooks command 裸用 ${BARE} 作 runtime——CC 不回落 default 会致钩子全废,须经 run-js.sh`)
      }
    }
    const mcpPath = join(dir, '.mcp.json')
    if (existsSync(mcpPath)) {
      const servers = JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers || {}
      for (const s of Object.values(servers)) {
        assert.notEqual(s.command, BARE, `${name} .mcp.json command 裸用 ${BARE}——node-only 机器会挂,须经 run-js.sh`)
      }
    }
  }
})
