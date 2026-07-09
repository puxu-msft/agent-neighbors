#!/usr/bin/env bun
// cli.mjs — unbun 子命令分发骨架 + extract 子命令。
//
// 只解剖 Claude Code 的 Bun --compile SFX，全程纯读 + esbuild + strings，**绝不执行目标二进制**。
// 本任务实现 extract；其余子命令（assets/split/layout/diff/rebuild/cc）留占位提示，后续 task 填。
import { writeFileSync, readFileSync, mkdirSync, existsSync, openSync, closeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultBinary, readBinary } from './lib/bun-binary.mjs'
import { parseModuleGraph } from './lib/module-graph.mjs'
import { extractApp } from './lib/extract.mjs'
import { splitModules } from './lib/split.mjs'
import { beautify } from './lib/beautify.mjs'
import { computeLayout, formatLayout } from './lib/layout.mjs'
import { diffModuleSets } from './lib/diff.mjs'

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

// 后续 task 认领的子命令名：命中 → 「尚未实现」提示而非崩溃。dispatch 与 cli-extract 烟测的
// **单一真相源**——实现一个命令就从这里删名，烟测（`import { PLACEHOLDER }` 迭代）自动同步，
// 不再硬编码命令字面量、不再每 task 手动改测试。
export const PLACEHOLDER = new Set(['rebuild', 'cc'])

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

  // strings 走无 shell 的 execFileSync + fd 直写：不起 shell → bin 路径不经 shell quoting，
  // 含 `$(...)` / 反引号 / `$VAR` 的路径不会被求值（注入面消失，根治契约 JSON.stringify(bin) 缺陷）；
  // stdout 直接重定向到打开的 fd，绕过 execSync 默认 1MB maxBuffer（strings 输出 ~34MB 本会溢出）。
  const stringsPath = join(outdir, 'strings-n6.txt')
  const fd = openSync(stringsPath, 'w')
  try {
    execFileSync('strings', ['-a', '-n', '6', bin], { stdio: ['ignore', fd, 'inherit'] })
  } finally {
    closeSync(fd)
  }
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

// split 核心：拿 app bundle（二进制走 extractApp，或直接读已提取的 app.js）→ 按模块 wrapper 切分
// → 逐模块写 `NNNNN-<handle>.js`（seq 左补零 5 位，文件名带 seq 前缀天然唯一）+ 汇总 `index.json`。
// 输入判别：argv[3] 缺省 → defaultBinary()（二进制）；以 `.js` 结尾 → readFileSync 当 app.js 直接读。
// 6000+ 文件同步写盘，默认落共享 gitignored `refs/<name>/modules/`（不写进被 git 追踪处）。
// 测试可传 { app, version } 复用缓存、免重复读 257MB 二进制。stderr 打印进度，不污染 stdout。
// 返回 { outdir, index } 便于测试断言与后续子命令消费。
export function runSplit({ input, outdir, app, version } = {}) {
  if (app == null) {
    input = input || defaultBinary()
    if (input.endsWith('.js')) {
      // 已提取的 app.js：直接读文件当 app。version 从 basename 推得（无权威锚 → best-effort）。
      console.error(`[split] reading app.js ${input}`)
      app = readFileSync(input, 'utf8')
      version = version ?? basename(input).replace(/\.js$/, '')
    } else {
      // 二进制：走 extractApp 权威切 app bundle + 版本锚。
      console.error(`[split] reading ${input}`)
      const ex = extractApp(input)
      app = ex.app
      version = version ?? ex.version
    }
  }
  version = version || 'app'

  const { modules, helpers } = splitModules(app)
  outdir = (outdir || join(repoRoot(), 'refs', `claude-code-${version}`, 'modules')).replace(/\/$/, '')
  mkdirSync(outdir, { recursive: true })

  // seq 前缀补零宽度：≥5 位（Claude ~6000 模块恒 5 位），任意大 SFX 按 count 加宽，保 lexical 排序不塌。
  const pad = Math.max(5, String(Math.max(0, modules.length - 1)).length)
  const indexModules = []
  for (const m of modules) {
    // 文件名 = NNNNN-<handle>.js。seq 前缀已天然唯一（不同 seq 同 minified 名不撞）；
    // handle 罕见含文件系统非法字符 → sanitize 成 `_`（仅影响文件名，index.handle 仍存原名）。
    const safeHandle = m.handle.replace(/[^A-Za-z0-9._$-]/g, '_')
    const file = `${String(m.seq).padStart(pad, '0')}-${safeHandle}.js`
    writeFileSync(join(outdir, file), app.slice(m.start, m.end)) // 该模块源 `X=<helper>(…)`
    indexModules.push({
      seq: m.seq,
      handle: m.handle,
      kind: m.kind,
      start: m.start,
      end: m.end,
      bytes: m.end - m.start,
      file,
    })
  }

  const index = { version, helpers, count: modules.length, modules: indexModules }
  const indexPath = join(outdir, 'index.json')
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')

  const esm = modules.filter((m) => m.kind === 'esm').length
  const cjs = modules.filter((m) => m.kind === 'cjs').length
  console.error(`[split] ${modules.length} modules (${esm} esm / ${cjs} cjs) → ${outdir}`)

  return { outdir, index }
}

// assets 核心：纯读 bin → 静态解 module-graph → 切「非入口」资产 blob（除 app cli.js 本体外的
// 所有 blob：2 个 .node napi 原生模块、辅助 js、mermaid 等 file-loader 资产）逐个写盘。绝不执行目标
// 二进制、不启发式扫描 —— offset/length 全取 module-graph 权威值。文件名用 blob.name 的 basename
// （内联 `/$bunfs/root/image-processor.node` → `image-processor.node`）；name 为 null/空时回落
// `blob-<offset>.bin`（评审 m1：name 来源由 P0-a 确证，可能无内联名）。注：活二进制无内嵌 sourcemap
// （FINDINGS P0-e），资产集即 graph 里的非入口 blob，不硬造 sourcemap.json。默认落共享 gitignored
// `refs/claude-code-<name>/assets/`（不写进被 git 追踪处）。stderr 打印进度，不污染 stdout。
// 返回 { outdir, assets:[{name,file,offset,length,loader}] } 便于测试断言与后续子命令消费。
export function runAssets({ bin, outdir } = {}) {
  bin = bin || defaultBinary()
  console.error(`[assets] reading ${bin}`)
  const { buf } = readBinary(bin)
  const { blobs } = parseModuleGraph(bin)

  outdir = (outdir || join(repoRoot(), 'refs', `claude-code-${basename(bin)}`, 'assets')).replace(/\/$/, '')
  mkdirSync(outdir, { recursive: true })

  const assets = []
  for (const b of blobs) {
    if (b.isEntry) continue // app cli.js 本体归 extract/split，不作资产
    // 文件名 = blob.name 的 basename；name 为 null/空 → 回落 blob-<offset>.bin（评审 m1）。
    const file = b.name ? basename(b.name) : `blob-${b.offset}.bin`
    writeFileSync(join(outdir, file), buf.subarray(b.offset, b.offset + b.length))
    assets.push({ name: b.name || null, file, offset: b.offset, length: b.length, loader: b.loader })
  }

  console.error(`[assets] wrote ${assets.length} assets → ${outdir}`)
  return { outdir, assets }
}

// layout 核心：纯读 bin → 静态解 module-graph + ELF section → 分账体积构成（引擎 / app cli.js /
// 资产 / JSC 字节码+元数据 / 其余段），打人类可读表到 stderr + 写结构化 layout.json 到 outdir。绝不执行
// 目标二进制、边界全来自 module-graph + ELF，**绝不启发式 latin1 扫可打印 run**（Global Constraints）。
// 默认落共享 gitignored `refs/claude-code-<name>/layout.json`。返回 { outdir, layout } 便于测试与下游消费。
export function runLayout({ bin, outdir } = {}) {
  bin = bin || defaultBinary()
  console.error(`[layout] reading ${bin}`)
  const layout = computeLayout(bin)
  console.error(formatLayout(layout))

  outdir = (outdir || join(repoRoot(), 'refs', `claude-code-${basename(bin)}`)).replace(/\/$/, '')
  mkdirSync(outdir, { recursive: true })
  const layoutPath = join(outdir, 'layout.json')
  writeFileSync(layoutPath, JSON.stringify(layout, null, 2) + '\n')
  console.error(`[layout] wrote ${layoutPath}`)

  return { outdir, layout }
}

// diff 核心：读两个 split 产物的 index.json（吃目录 → 自动补 modules/index.json，或直接吃 index.json
// 路径），调 diffModuleSets 归一 minifier 改名后比对模块集合，打摘要到 stderr + 写结构化 diff.json 到
// outdir。纯读 index.json（纯数据），不碰二进制。返回 { outdir, outPath, diff } 便于测试与下游消费。
// 输入解析：以 `.json` 结尾 → 直接当 index.json；否则视作 split 目录、补 `modules/index.json`。
function resolveIndexPath(p) {
  return p.endsWith('.json') ? p : join(p, 'modules', 'index.json')
}

export function runDiff({ a, b, outdir } = {}) {
  const pathA = resolveIndexPath(a)
  const pathB = resolveIndexPath(b)
  console.error(`[diff] A ${pathA}`)
  console.error(`[diff] B ${pathB}`)
  const indexA = JSON.parse(readFileSync(pathA, 'utf8'))
  const indexB = JSON.parse(readFileSync(pathB, 'utf8'))

  const { added, removed, changed, renamed, unchanged } = diffModuleSets(indexA, indexB)
  const summary = {
    added: added.length,
    removed: removed.length,
    changed: changed.length,
    renamed: renamed.length,
    unchanged,
  }
  // richest-context：结构化产物带全 provenance（两侧路径 / 版本）+ 完整分类明细，不预裁剪。
  const diff = {
    a: pathA,
    b: pathB,
    versionA: indexA.version,
    versionB: indexB.version,
    summary,
    added,
    removed,
    changed,
    renamed,
  }

  console.error(
    `[diff] +${summary.added} added / -${summary.removed} removed / ` +
      `~${summary.changed} changed / →${summary.renamed} renamed / =${summary.unchanged} unchanged`,
  )

  outdir = (outdir || process.cwd()).replace(/\/$/, '')
  mkdirSync(outdir, { recursive: true })
  const outPath = join(outdir, 'diff.json')
  writeFileSync(outPath, JSON.stringify(diff, null, 2) + '\n')
  console.error(`[diff] wrote ${outPath}`)

  return { outdir, outPath, diff }
}

// 子命令分发：switch(argv[2])。未知命令 → 用法提示 + 非零退出码；占位命令 → 尚未实现提示（退出 0）。
export function dispatch(argv) {
  const cmd = argv[2]
  switch (cmd) {
    case 'extract':
      // 空串 argv[3]/argv[4] → 回落默认（defaultBinary / refs/<name>）。
      runExtract({ bin: argv[3] || undefined, outdir: argv[4] || undefined })
      return
    case 'split':
      // 空串 argv[3]/argv[4] → 回落默认（defaultBinary 二进制 / refs/<name>/modules）。
      runSplit({ input: argv[3] || undefined, outdir: argv[4] || undefined })
      return
    case 'assets':
      // 空串 argv[3]/argv[4] → 回落默认（defaultBinary / refs/<name>/assets）。
      runAssets({ bin: argv[3] || undefined, outdir: argv[4] || undefined })
      return
    case 'layout':
      // 空串 argv[3]/argv[4] → 回落默认（defaultBinary / refs/<name>）。
      runLayout({ bin: argv[3] || undefined, outdir: argv[4] || undefined })
      return
    case 'diff':
      // diff <dirA|indexA.json> <dirB|indexB.json> [outdir]。缺 A/B → 用法提示 + 非零退出。
      if (!argv[3] || !argv[4]) {
        console.error('usage: unbun diff <dirA|indexA.json> <dirB|indexB.json> [outdir]')
        process.exitCode = 1
        return
      }
      runDiff({ a: argv[3], b: argv[4], outdir: argv[5] || undefined })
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
