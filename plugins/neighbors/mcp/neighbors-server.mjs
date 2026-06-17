// chat MCP server 入口（.mcp.json 指向本文件）—— node: 零依赖 bootstrap。
//
// 实测（CC 自有 MCP 日志 × SessionStart 钩子 FS 写时刻自然实验，N=13 双向跨零）：CC 与 SessionStart
// 钩子**并发**启动 MCP server，非串行门控。故首次安装 / lockfile 变更时，ensure-deps 可能尚未把依赖装进
// ${CLAUDE_PLUGIN_DATA}/node_modules，裸顶层 import SDK 会崩。因此顶层只用 node:，等依赖就绪（哨兵）后
// 再动态 import 真实现（其第三方依赖经 _deps.mjs 的 createRequire shim 解析）。超时则非零退出，CC 会在
// reconnect / 下一会话补连。
import { waitForDeps } from './_bootstrap.mjs'

if (!(await waitForDeps())) {
  process.stderr.write('[neighbors] 运行时依赖未就绪（ensure-deps 未完成/失败）；chat MCP 启动放弃，下次会话重试。\n')
  process.exit(1)
}
const { runStdio } = await import('./neighbors-server.impl.mjs')
await runStdio()
