// channel MCP server 入口（.mcp.json 指向本文件）—— node: 零依赖 bootstrap。
// 同 neighbors-server.mjs：等运行时依赖就绪后动态 import 真实现（推送泵）。见 _bootstrap.mjs / _deps.mjs。
import { waitForDeps } from './_bootstrap.mjs'

if (!(await waitForDeps())) {
  process.stderr.write('[neighbors channel] 运行时依赖未就绪；channel 推送启动放弃，下次会话重试。\n')
  process.exit(1)
}
const { runChannel } = await import('./channel-server.impl.mjs')
await runChannel()
