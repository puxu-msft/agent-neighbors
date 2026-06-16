// messages.mjs：agent/用户面**共享文本**的单一来源（Layer 1）。
// 只收"跨文件复用 / 约定关键 / 易漂移"的串；一次性、与本地校验逻辑强耦合的报错留在原处（抽离反伤可读性）。
// 纯 common/lib 依赖（仅 timefmt），随两个 MCP bundle 内联 + 由 build 镜像进裸钩子 scripts/lib——
// 与 timefmt.mjs / config.mjs 同模式，零额外依赖、install-by-copy 安全、bundle-freshness 照常守。
//
// 现状（待 rewire 的调用点，须与 golden-puma/scarlet-heron 协调——这些串多在其刚重构的文件里）：
//   REMINDER            ← deliver.mjs:7（投递批末尾） + on-session-start.mjs:44（persona，措辞曾漂移）
//   EXPECTS_REPLY_MARK  ← deliver.mjs（formatMessages 给收件方加尾标）
//   lockReacquireWarning← neighbors-server.mjs(lockAcquireText) / watcher-run.mjs / on-post-tool-use.mjs
//   currentTimeAnchor   ← deliver.mjs / neighbors-server.mjs / on-session-start.mjs（list/read/投递各渲染处）
//   REPLY_REF_HINT      ← neighbors-server.mjs(send 描述) / channel-server.mjs(reply 描述)
//   WAITS_END_TURN      ← send-core.mjs(expects_reply 武装成功) / neighbors-server.mjs(lock-wait 武装成功)
import { nowStamp } from './timefmt.mjs'

// 自律提醒：投递批末尾 + persona 注入共用一句（消除 deliver / on-session-start 两处措辞漂移）。
export const REMINDER = '（仅在消息确实需要你行动或回应时才处理/回复；无需处理则继续手头工作，不要为了回复而回复。）'

// 期待回应尾标：formatMessages 给收件方每条带 expects_reply 的消息加；中性、可不回（A4 修复后不含"超时自决"不恒真承诺）。
export const EXPECTS_REPLY_MARK = ' ⏳期待回应(无相关信息可不回)'

// #编号→reply_to 线程化说明：send / reply 工具描述共用的一句。
export const REPLY_REF_HINT = '回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。'

// .waits 自动唤醒引导（hook 模式默认）：expects_reply / lock-wait 武装成功后共用——无 Bash 悬空引用。
export const WAITS_END_TURN = '结束本回合即可——应答到达（或等待超时）会自动唤醒你（无需手动武装）。'

// "当前时间"锚点：list/read/投递各自渲染时取 fresh now，统一前缀（不陈旧）。
export function currentTimeAnchor(now) {
  return `当前时间 ${nowStamp(now)}。`
}

// 锁 re-acquire 强约定：被唤醒（lock-maybe-free）只表示"可以再试"、仍未持有——必须再 acquire、仅 ✅ 才可进入。
// 这条防误闯临界区的硬约定原散在 3 处文件，最该单点化。
export function lockReacquireWarning(resource, from) {
  return `⚠️ 被唤醒（lock-maybe-free）只表示"可以再试"、你**仍未持有**——必须再次 lock(op="acquire", resource="${resource}", from="${from}")，仅当返回 ✅ 才可进入该区段。`
}
