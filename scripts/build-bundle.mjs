import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

// 仅 MCP 服务器打包为自包含运行时产物（内联 SDK/zod/ulid，均 ESM）。
// 钩子脚本裸跑零依赖（scripts/on-*.mjs + scripts/lib/* 只用 node: 内建），不打包。
// 改 mcp/* 或被 MCP 引用的 scripts/lib/* 后须 npm run build 重建 bundle 并提交。
// BUILD_OPTIONS 为各入口共享的基础选项（entryPoints 在构建时按 ENTRIES 逐个注入）。
export const BUILD_OPTIONS = {
  bundle: true,
  platform: 'node',
  format: 'esm',
}
// 待构建的 MCP 入口 → 产物映射。新增 MCP server 在此追加一行即可。
const ENTRIES = [
  ['mcp/neighbors-server.mjs', 'mcp/neighbors-server.bundle.mjs'],
  ['mcp/channel-server.mjs', 'mcp/channel-server.bundle.mjs'],
]
export function buildBundle(extra = {}) {
  return build({ ...BUILD_OPTIONS, ...extra })
}
function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
if (isMain()) {
  for (const [entry, out] of ENTRIES) {
    await buildBundle({ entryPoints: [entry], outfile: out })
    console.log(`built ${out}`)
  }
}
