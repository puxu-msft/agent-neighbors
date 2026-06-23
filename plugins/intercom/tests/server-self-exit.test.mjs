import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

// 回归:stdio MCP server 在客户端(CC)断开时必须自退,不残留孤儿进程。
// 真因实证(真 SDK + unix socket + 客户端突死):SDK StdioServerTransport 不监听 stdin EOF,channel 的
// fs.watch/tick 又钉住事件循环 → 断开后不退、累积孤儿(曾达 80 个)。修复:_exit-on-disconnect.mjs 挂
// stdin end/close/error + transport.onclose → process.exit(0)。本测试 spawn 真 bootstrap 验端到端自退。
// 用 process.execPath:node-test 下 node、bun-test 下 bun,各自 runtime 自测。

const PLUGIN_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const ARM_MS = 1200 // 等 bootstrap 连接 + 武装 exitOnDisconnect 后再关 stdin
const EXIT_BUDGET_MS = 6000

function spawnServer(entry, projDir) {
  const env = { ...process.env }
  delete env.CLAUDE_PLUGIN_DATA // dev:依赖在仓库 node_modules,depsReady=true,绝不触发安装
  env.INTERCOM_PROJECT_DIR = projDir
  env.CLAUDE_CODE_SESSION_ID = 'self-exit-test-sid' // 合法格式、未注册 → resolveAlias 返回 null(channel 干净早返回)
  env.INTERCOM_DIAG = '0'
  return spawn(process.execPath, [join(PLUGIN_ROOT, 'mcp', entry)], { stdio: ['pipe', 'ignore', 'ignore'], env })
}
function waitExit(child, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms)
    child.on('exit', (code) => { clearTimeout(t); resolve(code ?? 0) })
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 合并后唯一 stdio MCP server = intercom-server.mjs（工具 + channel 推送泵同进程）；channel-server.mjs 入口已删。
for (const entry of ['intercom-server.mjs']) {
  test(`${entry}: 客户端断开(stdin 关闭)→ server 自退,不残留孤儿`, async () => {
    const proj = realpathSync(mkdtempSync(join(tmpdir(), 'self-exit-')))
    const child = spawnServer(entry, proj)
    try {
      await sleep(ARM_MS) // 等连接 + 武装
      assert.equal(child.exitCode, null, `${entry} 不应在客户端断开前就退出(启动期崩?)`)
      child.stdin.end() // 模拟客户端断开
      const code = await waitExit(child, EXIT_BUDGET_MS)
      if (code === null) { try { child.kill('SIGKILL') } catch { /* noop */ } }
      assert.equal(code, 0, `${entry} 应在 stdin 关闭后干净自退 code=0(实得 ${code === null ? '超时未退=孤儿' : code})`)
    } finally {
      try { child.kill('SIGKILL') } catch { /* noop */ }
      rmSync(proj, { recursive: true, force: true })
    }
  })
}
