import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildBundle } from '../scripts/build-bundle.mjs'

test('提交的 bundle 与源码一致（若失败请运行 npm run build 并提交）', async () => {
  const result = await buildBundle({ write: false })
  const fresh = result.outputFiles[0].text
  const committed = readFileSync('mcp/neighbors-server.bundle.mjs', 'utf8')
  assert.equal(committed, fresh)
})
