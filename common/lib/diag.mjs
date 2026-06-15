// 诊断旁路：详情走 stderr → Claude Code 收进 MCP server 日志（`--debug` 可见、落盘），0 模型上下文 token。
// 默认开；置 NEIGHBORS_DIAG=0 静音（如测试）。⚠️ stdout 是 JSON-RPC 通道，严禁写——只用 stderr。
// 单一来源：neighbors-server / send-core / channel-server 共用此 diag，避免漂移。
export function diag(line) {
  if (process.env.NEIGHBORS_DIAG !== '0') {
    try { process.stderr.write(`[neighbors] ${line}\n`) } catch { /* noop */ }
  }
}
