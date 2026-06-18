// 客户端(CC)断开时让 **stdio** MCP server 自退,防进程在 WSL `/init` 下长期残留。
//
// 实证(真 SDK + unix socket + 客户端进程突死):SDK 的 StdioServerTransport **不监听 stdin EOF**,
// channel 的 fs.watch/setInterval 又钉住事件循环 → 客户端断开后 server 不退、被 reparent 到 /init 长期
// 空转、历次会话累积(实测曾达 80 个孤儿)。挂 stdin end/close/error + transport.onclose → process.exit(0)
// 后,node 与 bun 都在 ~400–600ms 内自退(突死断开亦触发)。
//
// ownership 语义:仅 **stdio(client-owned)** 模式用——server 由唯一 client spawn、为其独占服务,client
// 死即无可服务对象,自退是正确生命周期。**http(self-owned daemon)模式绝不挂此**(它要持续服务多连接)。
// node: 零依赖。
export function exitOnDisconnect(transport) {
  let exiting = false
  const bye = () => {
    if (exiting) return
    exiting = true
    try { process.exit(0) } catch { /* noop */ }
  }
  // 入站 stdin 关闭/出错 = 客户端断开(stdio transport 的对端)。三事件覆盖优雅 end 与突死。
  process.stdin.on('end', bye)
  process.stdin.on('close', bye)
  process.stdin.on('error', bye)
  // 兜底:SDK transport 自身关闭(保留其原 onclose 再链 bye)。
  if (transport && typeof transport === 'object') {
    const prev = transport.onclose
    transport.onclose = () => {
      try { prev?.() } catch { /* noop */ }
      bye()
    }
  }
}
