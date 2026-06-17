// chat MCP server 入口（.mcp.json 指向本文件）—— node: 零依赖 bootstrap。
//
// 实测（CC 自有 MCP 日志 × SessionStart 钩子 FS 写时刻自然实验，N=13 双向跨零）：CC 与 SessionStart
// 钩子**并发**启动 MCP server，非串行门控。故首次安装 / lockfile 变更时依赖可能尚未装进
// ${CLAUDE_PLUGIN_DATA}/node_modules，裸顶层 import SDK 会崩。因此顶层只用 node:，**主动确保**依赖就绪
// （缺则自己装，不赌钩子先赢竞态）后再动态 import 真实现（第三方经 _deps.mjs 的 createRequire shim 解析）。
// 仍未就绪（冷装超预算 / 装失败）则非零退出，CC 会在 reconnect / 下一会话补连（钩子已在后台把安装跑完）。
import { ensureDepsReady } from './_bootstrap.mjs'

if (!(await ensureDepsReady())) {
  process.stderr.write('[neighbors] 运行时依赖未就绪（仍在后台安装）；chat MCP 本次启动放弃，下次会话自愈。\n')
  process.exit(1)
}
const { runStdio } = await import('./neighbors-server.impl.mjs')
await runStdio()
