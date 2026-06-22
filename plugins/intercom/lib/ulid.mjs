import { monotonicFactory } from './vendor/ulid.mjs'

// 官方 ulid 的单调工厂（vendored 进 ./vendor/ulid.mjs，零第三方依赖）：同进程内严格单调递增；
// 同毫秒自增随机分量，且即便 now 回拨（NTP/时钟调整）也绝不产生更小 id——修正手写版在时钟回拨下
// 会乱序的隐患（广播游标依赖 id 字典序，乱序会漏投）。仅 send-core（写消息）引用此模块。
const factory = monotonicFactory()

// 26 字符 Crockford base32 ULID。保留可注入 now 的签名（测试用）。
export function ulid(now = Date.now()) {
  return factory(now)
}
