import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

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
