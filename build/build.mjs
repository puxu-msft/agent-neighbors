import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import {
  realpathSync, mkdirSync, readdirSync, copyFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

// 仓库根（build/ 的上一级）。所有路径相对它解析，使本脚本可从任意 cwd 运行。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const abs = (p) => join(ROOT, p)

// MCP 服务器打包为自包含运行时产物（内联 SDK/zod/ulid，均 ESM）。
// 钩子脚本裸跑零依赖（plugins/neighbors/scripts/* + 其 lib/* 只用 node: 内建），不打包。
// redis 标为 external：不打进 bundle，运行时仅在选择 redis 后端时从 node_modules 加载，
// 保持产物 FS-zero-dep / 拷贝即装。
export const BUILD_OPTIONS = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['redis'],
  // 路径注释恒相对 ROOT（=本 checkout 根、node_modules 所在），与进程 cwd 无关 → bundle 字节确定性、
  // 跨 cwd/checkout 不漂移（根治:从外来 cwd 跑 build.mjs 时 esbuild 默认按 cwd 注路径 → node_modules 漂成 ../../../）。
  absWorkingDir: ROOT,
}

// 共享 lib 的单一来源。assemble 时镜像复制到 neighbors 插件的 scripts/lib（钩子运行时按 ./lib 解析）。
export const LIB_SRC = 'common/lib'
export const LIB_DEST = 'plugins/neighbors/scripts/lib'

// 待构建的 MCP 入口 → 产物映射（DRY：freshness 测试从此导入，不再复制表）。
export const ENTRIES = [
  ['plugins/neighbors/mcp/neighbors-server.mjs', 'plugins/neighbors/mcp/neighbors-server.bundle.mjs'],
  ['plugins/neighbors-channel/mcp/channel-server.mjs', 'plugins/neighbors-channel/mcp/channel-server.bundle.mjs'],
]

export function buildBundle(extra = {}) {
  return build({ ...BUILD_OPTIONS, ...extra })
}

// 递归列出 lib 下所有 .mjs 的相对路径（含子目录，如 storage/index.mjs、storage/fs/kv.mjs）。
// build 与 freshness 测试共用，保证"源集合"单一定义。
export function listLibFiles(dir, prefix = '') {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...listLibFiles(join(dir, e.name), rel))
    else if (e.name.endsWith('.mjs')) out.push(rel)
  }
  return out
}

// 把 common/lib 递归镜像到 plugins/neighbors/scripts/lib（含 storage/ 子树）：
// 先整体删除目标再逐文件复制，保证目标是源的精确字节副本、无陈旧（freshness 测试以此为断言）。
export function assembleLib() {
  const srcDir = abs(LIB_SRC)
  const destDir = abs(LIB_DEST)
  rmSync(destDir, { recursive: true, force: true })
  const files = listLibFiles(srcDir)
  for (const rel of files) {
    const dest = join(destDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(srcDir, rel), dest)
  }
  return files
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}

if (isMain()) {
  const copied = assembleLib()
  console.log(`assembled ${LIB_DEST} (${copied.length} files)`)
  for (const [entry, out] of ENTRIES) {
    // 与 bundle-freshness 测试同源构建（write:false → outputFiles[0].text → writeFileSync），保证
    // `npm run build` 的产物字节 == freshness 比对的字节、与 cwd 无关。
    // （历史坑:用 esbuild `outfile` 会按 outfile 相对目录注路径注释，与 freshness 的 write:false 在某些
    //  cwd/esbuild 版本下漂移 → 谁跑 build+提交就引入 freshness 失败。统一为 write:false 根治。）
    const result = await buildBundle({ entryPoints: [abs(entry)], write: false })
    writeFileSync(abs(out), result.outputFiles[0].text)
    console.log(`built ${out}`)
  }
}
