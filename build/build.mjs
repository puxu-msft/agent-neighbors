import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import {
  realpathSync, mkdirSync, readdirSync, copyFileSync, rmSync, existsSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

// 仓库根（build/ 的上一级）。所有路径相对它解析，使本脚本可从任意 cwd 运行。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const abs = (p) => join(ROOT, p)

// MCP 服务器打包为自包含运行时产物（内联 SDK/zod/ulid，均 ESM）。
// 钩子脚本裸跑零依赖（plugins/neighbors/scripts/* + 其 lib/* 只用 node: 内建），不打包。
export const BUILD_OPTIONS = {
  bundle: true,
  platform: 'node',
  format: 'esm',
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

// 把 common/lib 镜像到 plugins/neighbors/scripts/lib：先删除目标里已不在源中的陈旧文件，
// 再逐个复制，保证目标是源的精确字节副本（freshness 测试以此为断言）。
export function assembleLib() {
  const srcDir = abs(LIB_SRC)
  const destDir = abs(LIB_DEST)
  mkdirSync(destDir, { recursive: true })
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))
  const srcSet = new Set(srcFiles)
  if (existsSync(destDir)) {
    for (const f of readdirSync(destDir)) {
      if (!srcSet.has(f)) rmSync(join(destDir, f), { force: true })
    }
  }
  for (const f of srcFiles) copyFileSync(join(srcDir, f), join(destDir, f))
  return srcFiles
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}

if (isMain()) {
  const copied = assembleLib()
  console.log(`assembled ${LIB_DEST} (${copied.length} files)`)
  for (const [entry, out] of ENTRIES) {
    await buildBundle({ entryPoints: [abs(entry)], outfile: abs(out) })
    console.log(`built ${out}`)
  }
}
