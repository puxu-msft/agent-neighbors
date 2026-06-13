import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

// 仅 MCP 服务器打包为自包含运行时产物（内联 SDK/zod/ulid，均 ESM）。
// 钩子脚本裸跑零依赖（scripts/on-*.mjs + scripts/lib/* 只用 node: 内建），不打包。
// 改 mcp/* 或被 MCP 引用的 scripts/lib/* 后须 npm run build 重建 bundle 并提交。
export const BUILD_OPTIONS = {
  entryPoints: ['mcp/neighbors-server.mjs'],
  bundle: true,
  platform: 'node',
  format: 'esm',
}
export function buildBundle(extra = {}) {
  return build({ ...BUILD_OPTIONS, ...extra })
}
function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
if (isMain()) {
  await buildBundle({ outfile: 'mcp/neighbors-server.bundle.mjs' })
  console.log('built mcp/neighbors-server.bundle.mjs')
}
