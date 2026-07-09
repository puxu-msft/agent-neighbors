#!/usr/bin/env bun
// cli.mjs — unbun 子命令分发骨架 + extract 子命令。
//
// 只解剖 Claude Code 的 Bun --compile SFX，全程纯读 + esbuild + strings，**绝不执行目标二进制**。
// 本任务实现 extract；其余子命令（assets/split/layout/diff/rebuild/cc）留占位提示，后续 task 填。
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultBinary } from './lib/bun-binary.mjs'
import { extractApp } from './lib/extract.mjs'
import { beautify } from './lib/beautify.mjs'

// 从本脚本向上找含 `.git` 的目录 → 默认产物落共享 gitignored `<repo-root>/refs/`，与 cwd 无关。
// 回落 process.cwd()（脱离仓库运行时的 best-effort）。照旧 extract-bundle.mjs。
export function repoRoot() {
  let d = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(d, '.git'))) return d
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return process.cwd()
}

// 后续 task 认领的子命令名：命中 → 「尚未实现」提示而非崩溃。
const PLACEHOLDER = new Set(['assets', 'split', 'layout', 'diff', 'rebuild', 'cc'])

// extract 核心：纯读 bin → 权威切 app bundle → esbuild 美化 → 写盘四产物。
// 返回 { outdir, manifest } 便于测试断言与后续子命令消费。stderr 打印进度，不污染 stdout。
export function runExtract({ bin, outdir } = {}) {
  bin = bin || defaultBinary()
  console.error(`[extract] reading ${bin}`)
  const { app, version, blob } = extractApp(bin)
  const pretty = beautify(app)
  outdir = (outdir || join(repoRoot(), 'refs', `claude-code-${version || basename(bin)}`)).replace(/\/$/, '')
  mkdirSync(outdir, { recursive: true })

  const appPath = join(outdir, 'app.js')
  writeFileSync(appPath, app)
  console.error(`[extract] wrote ${appPath} (${app.length} bytes)`)

  const prettyPath = join(outdir, 'app.pretty.js')
  writeFileSync(prettyPath, pretty)
  const prettyLines = pretty.split('\n').length
  console.error(`[extract] wrote ${prettyPath} (${prettyLines} lines)`)

  // strings 走 shell 重定向到文件，不经 execSync stdout 捕获：257MB 二进制的 strings 输出远超
  // execSync 默认 1MB maxBuffer，捕获必炸；重定向落盘是 extract-bundle.mjs 验证过的正确路径。
  const stringsPath = join(outdir, 'strings-n6.txt')
  execSync(`strings -a -n 6 ${JSON.stringify(bin)} > ${JSON.stringify(stringsPath)}`)
  console.error(`[extract] wrote ${stringsPath}`)

  const manifest = {
    version,
    binary: bin,
    blob: { offset: blob.offset, length: blob.length },
    appBytes: app.length,
    prettyLines,
    extractedAt: new Date().toISOString(),
  }
  const manifestPath = join(outdir, 'manifest.json')
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.error(`[extract] wrote ${manifestPath}`)

  return { outdir, manifest }
}

// 子命令分发：switch(argv[2])。未知命令 → 用法提示 + 非零退出码；占位命令 → 尚未实现提示（退出 0）。
export function dispatch(argv) {
  const cmd = argv[2]
  switch (cmd) {
    case 'extract':
      // 空串 argv[3]/argv[4] → 回落默认（defaultBinary / refs/<name>）。
      runExtract({ bin: argv[3] || undefined, outdir: argv[4] || undefined })
      return
    default:
      if (PLACEHOLDER.has(cmd)) {
        console.error(`[unbun] '${cmd}' not yet implemented`)
        return
      }
      console.error('usage: unbun <extract|assets|split|layout|diff|rebuild|cc> [bin] [outdir]')
      if (cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h') {
        console.error(`[unbun] unknown command '${cmd}'`)
        process.exitCode = 1
      }
  }
}

if (import.meta.main) dispatch(process.argv)
