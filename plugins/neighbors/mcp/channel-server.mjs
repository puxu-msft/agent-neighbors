// channel MCP server 入口（.mcp.json 指向本文件）—— node: 零依赖 bootstrap。
// 同 neighbors-server.mjs：**主动确保**运行时依赖就绪后动态 import 真实现（推送泵）。见 _bootstrap.mjs / _deps.mjs。
import { ensureDepsReady } from './_bootstrap.mjs'

if (!(await ensureDepsReady())) {
  process.stderr.write('[neighbors channel] 运行时依赖未就绪（仍在后台安装）；channel 推送本次启动放弃，下次会话自愈。\n')
  process.exit(1)
}
const { runChannel } = await import('./channel-server.impl.mjs')
await runChannel()
