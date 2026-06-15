import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildBundle } from '../scripts/build-bundle.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../mcp/neighbors-server.bundle.mjs'

const ENTRIES = [
  ['mcp/neighbors-server.mjs', 'mcp/neighbors-server.bundle.mjs'],
  ['mcp/channel-server.mjs', 'mcp/channel-server.bundle.mjs'],
]

for (const [entry, out] of ENTRIES) {
  test(`提交的 bundle 与源码一致：${out}（若失败请运行 npm run build 并提交）`, async () => {
    const result = await buildBundle({ entryPoints: [entry], write: false })
    const fresh = result.outputFiles[0].text
    const committed = readFileSync(out, 'utf8')
    assert.equal(committed, fresh)
  })
}

// 执行级冒烟：直接从 *bundle* 取 buildServer 经 MCP 协议调 send，
// 真正运行打包后的 ulid/zod。字节比对测不出运行时崩（如 CJS require、ESM 歧义），此测能。
test('bundle 可执行：经 MCP 协议调 send（运行打包的 ulid/zod）', async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'bsmoke-')))
  delete process.env.NEIGHBORS_DIR
  const server = buildServer()
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 't', version: '0' })
  await Promise.all([server.connect(st), client.connect(ct)])
  const res = await client.callTool({ name: 'send', arguments: { from: 'amber-fox', to: 'broadcast', body: 'bundle-smoke' } })
  assert.match(res.content[0].text, /已发送/)
  await client.close()
})
