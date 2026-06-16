// messages.mjs：agent/用户面**共享文本**的单一来源——主要价值是"统一管理/审计/翻译"的目录，
// 其次才是去重（多数串其实是**语境变体**而非字节重复；语境变体存为各自具名常量、保措辞，别硬并）。
// 一次性、与本地校验逻辑强耦合的报错留在原处（抽离反伤可读性）。
// 纯 common/lib 依赖（仅 timefmt），随两个 MCP bundle 内联 + 由 build 镜像进裸钩子 scripts/lib——
// 与 timefmt.mjs / config.mjs 同模式，零额外依赖、install-by-copy 安全、bundle-freshness 照常守。
//
// rewire 须保各调用点输出 **byte 不变**（多处有 snapshot/子串断言；改措辞要先经 owner）。
import { nowStamp } from './timefmt.mjs'

// 自律提醒——两个**语境变体**（scarlet-heron 指明：非纯漂移，别并成一句）：
export const DELIVERY_REMINDER = '（仅在消息确实需要你行动或回应时才处理/回复；无需处理则继续手头工作，不要为了回复而回复。）' // deliver.mjs formatMessages 投递批尾
export const PERSONA_REPLY_NOTE = '注意：仅在消息确实需要你行动或回应时才回复；无需处理的消息不要回信，以免无意义往返。' // on-session-start persona 介绍

// 期待回应尾标：formatMessages 给收件方每条带 expects_reply 的消息加；A4 修复后中性措辞（**不含**"超时自决"不恒真承诺）。
export const EXPECTS_REPLY_MARK = ' ⏳期待回应(无相关信息可不回)'

// "当前时间"锚点：list/read 渲染时取 fresh now 的统一前缀（注：deliver 用"（当前 X）"、persona 用"会话启动时间 X"，格式各异、不共用此函数）。
export function currentTimeAnchor(now) {
  return `当前时间 ${nowStamp(now)}。`
}

// 锁 re-acquire 强约定（防误闯临界区）：被唤醒（lock-maybe-free）只表示“可以再试”、仍未持有——必须再 acquire、仅 ✅ 才可进入。
// 原为 neighbors-server.mjs(lockAcquireText 的 reAcquire) 的 const，单点化到此（byte 对齐 neighbors-server:28，含全角引号）。
// 注：on-post-tool-use 的 lock-free 注入是**另一条**更短的通用占位串（resource=..., from=你的别名、无"lock-maybe-free"），
// watcher-run 的"下一步"又是第三条——均与本串字节不同，是语境变体，**不并入**（保各自措辞、守 byte）。
export function lockReacquireWarning(resource, from) {
  return `⚠️ 被唤醒（lock-maybe-free）只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource="${resource}", from="${from}")，仅当返回 ✅ 才可进入该区段。`
}

// 下一阶段（golden-puma reply/lock 域，待其 review 后 wire）：reply/lock 两版 .waits 自动唤醒引导
// （措辞不同，按 golden-puma 要求分两常量或 waitsEndTurn(kind)，保各自措辞）；send/reply 描述里 #编号 提示亦各异，按需再议。
