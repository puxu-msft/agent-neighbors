// lib/backend-guard.mjs
// hook / watcher 入口共用的启动期后端守卫：配为 redis 但不可达时，stderr 报一次原因并优雅退出。
// 退出码 0 = 不唤醒/不阻塞/不注入，且绝不 hang——取代「redis 不可达时 watch 端口退化纯轮询、timeoutMs=0 永久挂起」。
// 与 MCP server 的启动 fail-fast 同源（assertBackendReady），差别仅在退出策略：
// server 非零终止（避免无效调用），hook 优雅 exit 0（不阻塞会话/不误唤醒）。
import { assertBackendReady } from './storage/index.mjs'

export async function assertBackendOrExit(tag) {
  try {
    await assertBackendReady()
  } catch (e) {
    process.stderr.write(`[neighbors ${tag}] ${e.message}\n`)
    process.exit(0)
  }
}
