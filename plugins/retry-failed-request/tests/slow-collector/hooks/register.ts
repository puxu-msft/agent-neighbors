import type { Register } from 'claude-code'

// 测试夹具：把 collector 流上的每条 api_error 记录压住 delayMs 再往下传，模拟外层另有插件挂 collector、记录晚于错误消息到达 retry-failed-request 的情形。
// 只用于 e2e.sh：EXTRA="--plugin-dir tests/slow-collector" 加载，选项写在 --settings 文件的 pluginConfigs["slow-collector@inline"].options。
export const register: Register = (on, options) => {
  const delayMs = options.delayMs ?? 50
  if (typeof delayMs !== 'number' || !(delayMs >= 0)) throw new Error(`delayMs 应为非负数，收到 ${JSON.stringify(delayMs)}`)

  on('telemetry.log', { to: 'collector', event: 'api_error' }, async ($, e, next) => {
    await $.clock.sleep(delayMs, { signal: next.signal }).catch(() => undefined)
    return next(e)
  })
}
