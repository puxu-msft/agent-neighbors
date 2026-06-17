import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  readFileSync, mkdtempSync, realpathSync, writeFileSync, cpSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildBundle, ENTRIES, LIB_SRC, LIB_DEST, listLibFiles } from '../build/build.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../plugins/neighbors/mcp/neighbors-server.bundle.mjs'
import { writeSelf } from '../common/lib/identity.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const abs = (p) => join(ROOT, p)

// (a) 提交的 bundle 必须与源码字节一致：用 no-write esbuild 现编对比，捕获“改了源没重建”。
for (const [entry, out] of ENTRIES) {
  test(`提交的 bundle 与源码一致：${out}（若失败请运行 npm run build 并提交）`, async () => {
    const result = await buildBundle({ entryPoints: [abs(entry)], write: false })
    const fresh = result.outputFiles[0].text
    const committed = readFileSync(abs(out), 'utf8')
    assert.equal(committed, fresh)
  })
}

// (b) 生成的裸 lib 副本必须与 common/lib 字节一致：捕获“改了 common/lib 没重新 assemble”。
test(`生成的 ${LIB_DEST} 与 ${LIB_SRC} 字节一致（递归，若失败请运行 npm run build 并提交）`, () => {
  const srcDir = abs(LIB_SRC)
  const destDir = abs(LIB_DEST)
  const srcFiles = listLibFiles(srcDir).sort()
  const destFiles = listLibFiles(destDir).sort()
  assert.deepEqual(destFiles, srcFiles, '裸副本（含子目录）须与 common/lib 完全一致')
  for (const rel of srcFiles) {
    assert.equal(
      readFileSync(join(destDir, rel), 'utf8'),
      readFileSync(join(srcDir, rel), 'utf8'),
      `${rel} 字节须与 common/lib 一致`,
    )
  }
})

// 执行级冒烟：直接从 *bundle* 取 buildServer 经 MCP 协议调 send，
// 真正运行打包后的 ulid/zod。字节比对测不出运行时崩（如 CJS require、ESM 歧义），此测能。
test('bundle 可执行：经 MCP 协议调 send（运行打包的 ulid/zod）', async () => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'bsmoke-')))
  delete process.env.NEIGHBORS_DIR
  process.env.CLAUDE_CODE_SESSION_ID = 'smoke-sid' // send 不再收 from，发方别名由服务器从 sid 解析
  process.env.NEIGHBORS_ALIAS_TRIES = '1'
  await writeSelf('smoke-sid', 'amber-fox')
  const server = buildServer()
  const [ct, st] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 't', version: '0' })
  await Promise.all([server.connect(st), client.connect(ct)])
  const res = await client.callTool({ name: 'send', arguments: { to: 'broadcast', body: 'bundle-smoke' } })
  assert.match(res.content[0].text, /已发送/)
  await client.close()
  delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.NEIGHBORS_ALIAS_TRIES
})

// install-by-copy 自包含证明（chat bundle，镜像下面的 channel 用例）：复制到无 sibling 临时目录仍可握手。
test('chat bundle 运行时自包含：复制到孤立临时目录仍可握手（install-by-copy 安全）', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chat-iso-')))
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'chat-iso-proj-')))
  delete process.env.NEIGHBORS_DIR
  try {
    const copied = join(dir, 'neighbors-server.bundle.mjs')
    cpSync(abs('plugins/neighbors/mcp/neighbors-server.bundle.mjs'), copied)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    const mod = await import(`file://${copied}`)
    assert.equal(typeof mod.buildServer, 'function', 'bundle 应导出 buildServer')
    const server = mod.buildServer()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 't', version: '0' })
    await Promise.all([server.connect(st), client.connect(ct)])
    const tools = await client.listTools()
    assert.ok(tools.tools.some((t) => t.name === 'send'), '隔离运行的 chat bundle 应注册 send 工具')
    await client.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// install-by-copy 自包含证明：把 channel bundle 复制到无任何 sibling（无 common/、无 ../）的临时目录，
// 从那里 import 并经 MCP 握手协商能力。能通过即证明 bundle 未泄漏任何 `../` 运行时依赖。
test('channel bundle 运行时自包含：复制到孤立临时目录仍可握手（install-by-copy 安全）', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'chan-iso-')))
  try {
    const copied = join(dir, 'channel-server.bundle.mjs')
    cpSync(abs('plugins/neighbors/mcp/channel-server.bundle.mjs'), copied)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
    const mod = await import(`file://${copied}`)
    assert.equal(typeof mod.buildChannelServer, 'function', 'bundle 应导出 buildChannelServer')
    const server = mod.buildChannelServer()
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 't', version: '0' })
    await Promise.all([server.connect(st), client.connect(ct)])
    const caps = client.getServerCapabilities()
    assert.ok(caps.experimental && caps.experimental['claude/channel'], '隔离运行的 channel bundle 应协商出 claude/channel 能力')
    assert.ok(!caps.tools, '纯推送泵不注册 tools 能力')
    await client.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
