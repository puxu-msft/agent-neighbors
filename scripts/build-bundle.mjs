import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

// 所有需打包为自包含运行时产物的入口（MCP 服务器 + 三个钩子）。
// 打包后运行时零依赖（无 node_modules）；改 mcp/*、scripts/on-*、scripts/lib/* 后须 npm run build 重建并提交。
export const ENTRIES = [
  { in: 'mcp/neighbors-server.mjs', out: 'mcp/neighbors-server.bundle.mjs' },
  { in: 'scripts/on-session-start.mjs', out: 'scripts/on-session-start.bundle.mjs' },
  { in: 'scripts/on-post-tool-use.mjs', out: 'scripts/on-post-tool-use.bundle.mjs' },
  { in: 'scripts/on-stop.mjs', out: 'scripts/on-stop.bundle.mjs' },
]

const BASE = { bundle: true, platform: 'node', format: 'esm' }

export function buildOne(entryIn, extra = {}) {
  return build({ ...BASE, entryPoints: [entryIn], ...extra })
}

function isMain() {
  if (!process.argv[1]) return false
  try { return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]) } catch { return false }
}
if (isMain()) {
  for (const e of ENTRIES) {
    await buildOne(e.in, { outfile: e.out })
    console.log('built', e.out)
  }
}
