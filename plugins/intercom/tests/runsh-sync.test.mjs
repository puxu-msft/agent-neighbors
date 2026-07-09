// 跨插件不变量:每个 plugins/<plugin>/scripts/run.sh 必须与其它逐字节相同。
// run.sh 是 marketplace 自包含插件的运行时探测包装——安装时只拷本插件目录,故不能引用共享副本,
// 每个插件必带一份**拷贝**;此测试守住「拷贝不漂移」:任一插件改了 run.sh 忘同步其它 → 立即红。
// 它是仓库级不变量,恰好住在 CI 唯一跑的 intercom 测试套件里(checkout 全仓,可读到兄弟插件)。
// run.sh 已做成完全 plugin-agnostic(共享 env 名 CC_PLUGIN_RUNTIME、通用诊断标签),故可 byte-identical。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// tests/ 在 plugins/intercom/tests/ → 仓库根 = ../../../
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const PLUGINS_DIR = join(REPO_ROOT, 'plugins')

function findRunShFiles() {
  const out = []
  for (const name of readdirSync(PLUGINS_DIR)) {
    const p = join(PLUGINS_DIR, name, 'scripts', 'run.sh')
    if (existsSync(p)) out.push({ plugin: name, path: p, bytes: readFileSync(p) })
  }
  return out
}

test('所有 plugins/*/scripts/run.sh 逐字节相同(共享包装不漂移)', () => {
  const files = findRunShFiles()
  assert.ok(files.length >= 1, '至少应有一份 run.sh(intercom)')
  const [canon, ...rest] = files
  for (const f of rest) {
    assert.ok(
      canon.bytes.equals(f.bytes),
      `run.sh 漂移:${f.plugin}/scripts/run.sh 与 ${canon.plugin}/scripts/run.sh 不一致——` +
        `改了一处须同步全部(canonical 见 cc-plugin-hook-runtime skill)`,
    )
  }
})

test('run.sh 是 plugin-agnostic(不含任何具体插件名,才能跨插件 byte-identical)', () => {
  for (const f of findRunShFiles()) {
    const text = f.bytes.toString('utf8')
    assert.doesNotMatch(text, /INTERCOM_RUNTIME|CODEX_RUNTIME|\[intercom\]|\[codex/i,
      `${f.plugin}/scripts/run.sh 含插件专属文本,会破坏 byte-identical——用共享 CC_PLUGIN_RUNTIME + 通用标签`)
    assert.match(text, /CC_PLUGIN_RUNTIME/, `${f.plugin}/scripts/run.sh 应用共享 override env CC_PLUGIN_RUNTIME`)
  }
})
