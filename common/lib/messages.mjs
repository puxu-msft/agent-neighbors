// messages.mjs：agent/用户面**共享文本**的单一来源——主要价值是"统一管理/审计/翻译"的目录，
// 其次才是去重（多数串其实是**语境变体**而非字节重复；语境变体存为各自具名常量、保措辞，别硬并）。
// 一次性、与本地校验逻辑强耦合的报错留在原处（抽离反伤可读性）。
// 纯 common/lib 依赖（仅 timefmt），随两个 MCP bundle 内联 + 由 build 镜像进裸钩子 scripts/lib——
// 与 timefmt.mjs / config.mjs 同模式，零额外依赖、install-by-copy 安全、bundle-freshness 照常守。
//
// rewire 须保各调用点输出 **byte 不变**（多处有 snapshot/子串断言；改措辞要先经 owner）。
import { nowStamp } from './timefmt.mjs'

// 自律提醒——两个**语境变体**（scarlet-heron 指明：非纯漂移，别并成一句）：
export const DELIVERY_REMINDER = '（仅在你判断确实需要行动/回应时才处理/回复；否则继续手头的工作，不要无意义回信）' // deliver.mjs formatMessages 投递批尾
export const PERSONA_REPLY_NOTE = '注意：仅在你判断确实需要行动/回应时才处理/回复；否则继续手头的工作，不要无意义回信。' // on-session-start persona 介绍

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

// ── 工具描述（registerTool 的 description；静态串、翻译/审计价值高）──
// 此前无测试覆盖描述文本，故 byte 由 tests/tool-descriptions.test.mjs 钉死（防漂移 + 单点化 oracle）。
export const DESC_SEND = '向邻居发送消息。to 填 "broadcast"（广播）或某邻居别名（点对点）；from 必须填你的本会话别名。回复某条具体消息时，把它的 #编号（read/注入里每条前缀的 #xxxxxx）填入 reply_to，便于对方看清是回哪条。若确需对方回应，设 expects_reply=true（消息会标注“期待回应”；对方无相关信息时可不回，发起方超时自决）。广播默认不打断 idle 会话（避免惊群）；若这条广播确需立即唤醒全体 idle 接收方，设 wake=true（私信始终唤醒、无需 wake）。'
export const DESC_LIST = '列出当前在线的邻居（含你自己）、各自正在做什么、以及状态新鲜度（如“5 分钟前”，便于判断状态是否已过时）。呈现给用户时排除你自己。'
export const DESC_STATUS = '更新你当前正在做什么的简述，供其他邻居查看。from 必须填你的本会话别名。'
export const DESC_READ = '手动查看最近消息（不影响自动投递）：默认 channel="all" 合并广播与你自己的信箱；channel 可限定 "broadcast" 或 "inbox"。as 填你的别名以读取私信（inbox）。'
export const DESC_LOCK = '认领/释放资源区段（路径前缀，advisory 协作锁）。op="acquire" 认领（被占且 wait=true 时返回“武装等待”指令）；op="release" 释放（仅持有者可）。from 必填本会话别名。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入该区段。查看活动锁用只读 lock_list。'
export const DESC_LOCK_LIST = '列出当前所有活动的资源区段锁及其持有者与状态。'
export const DESC_REPLY = '回复邻居消息。to 填邻居别名或 "broadcast"；body 内容；可选 reply_to 填被回消息的 #编号。你的别名由服务器自动注入。广播默认不唤醒 idle 会话（防惊群）；确需唤醒设 wake=true。' // channel-server
export const CHANNEL_INSTRUCTIONS = '本服务把同项目其他会话（邻居）发给你的新消息实时推入上下文（<channel source="channel"> 事件）。需要回复某邻居时用 reply 工具（to=邻居别名或 "broadcast"，body=内容）；只在确需行动/回应时回复，避免无意义往返。消息来自同仓库可信邻居。' // channel-server 的 server instructions

// ── send-core 返回 + reply 等待引导（group B；request-reply.test 钉死子串）──
export function sentBroadcast(id) { return `已发送广播（id=${id}）。` }
export function sentTo(to, id) { return `已发送给 ${to}（id=${id}）。` }
// reply 等待**两版语境变体**（golden-puma：务必分常量、别揉）：hook 自动唤醒 vs agent watcher-run 回退（含 --reply-to，agent snapshot 钉死子串）。
export const REPLY_WAITS_HOOK = '期待回应。结束本回合即可——应答到达（或超时）会自动唤醒你；醒后应答已在信箱，直接读；超时 / 对端下线则自行决定重问或继续。'
export function replyWaitsAgent(id, resp) { return `期待回应。要等应答被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to ${id}${resp}  ，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问或继续。` }

// ── 锁工具文案（group C；lock-tools.test 钉死）──
export function lockHeld(resource, from, reentrant) {
  return `✅ 你现在持有 ${resource}${reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(op="release", resource="${resource}", from="${from}")。`
}
export function lockNotHeld(resource, holder, state) { return `❌ 你未持有 ${resource}；当前持有者 ${holder}（${state}）。` }
export const LOCK_RETRY_HINT = ' 可稍后重试，或改用不冲突的区段 / 广播协调。' // 接 lockNotHeld 之后（不 wait 时）
// 锁等待**两版语境变体**（别揉）：hook 自动唤醒 vs agent watcher-run 回退（含 --lock-free，snapshot 钉死）。
export const LOCK_WAITS_HOOK = '结束本回合即可——该区段释放或等待超时时会自动唤醒你（无需手动武装）。'
export function lockWaitsAgent(resource) {
  return `要等其释放后被唤醒：以 run_in_background 运行你的 watcher-run 命令（SessionStart/提醒里给过，含你的 session_id 与别名）并在末尾追加  --lock-free "${resource}"  ，然后结束本回合。`
}
export function lockReleased(resource) { return `✅ 已释放 ${resource}。` }
export function lockNotFound(resource) { return `${resource} 当前无人持有，无需释放。` }
export function lockNotYours(resource, holder, from) { return `未释放：${resource} 由 ${holder} 持有，非你（${from}）所持。` }

// ── neighbors-server list/status/read/lock_list 输出（group C2；mcp-server.test 子串 + server-outputs.test 逐字钉死）──
// list：空态 / 注册表失效降级 / 在线邻居头 / 行格式（含无状态占位）。
export const NO_NEIGHBORS = '当前没有其他在线邻居。'
export const REGISTRY_STALE = '（在线发现可能已失效：注册表里有会话文件但均无法识别，疑因平台升级改了格式。消息收发不受影响；若持续，请更新 neighbors 插件。）'
export const ONLINE_NEIGHBORS_HEAD = '在线邻居：' // 接 currentTimeAnchor(now) 之后
const NO_STATUS_TEXT = '（无任务简述）' // list 行内 text 缺省占位
export function listLine(alias, text, label) {
  return `- ${alias}：${text ?? NO_STATUS_TEXT}${label ? `（${label}）` : ''}`
}
// status：缺 from（**与 lock acquire 共用同一句**，真去重单点化）/ 过长 / 成功。
export const MISSING_FROM_ALIAS = '缺少 from：请填入本会话别名。'
export function statusTooLong(len, max) { return `状态过长（${len}>${max} 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。` }
export function statusUpdated(from) { return `已更新 ${from} 的任务简述。` }
// read：空态 / 行格式骨架（含广播显示名、回复标记）。**注意 deliver(D) 行格式近似但用"你"且带 mark——是另一变体，别并。**
export const NO_MESSAGES = '没有消息。'
export const BROADCAST_LABEL = '广播' // m.to === 'broadcast' 的收件方显示名
export function readLine({ ref, from, to, label, replyRef, body }) {
  const lab = label ? ` · ${label}` : ''
  const reply = replyRef ? ` ↩#${replyRef}` : ''
  return `[#${ref} ${from}→${to}${lab}${reply}] ${body}`
}
// lock op 错误 + acquire/release 报错（真去重：MISSING_FROM_ALIAS 与 illegalResource 各跨两处单点化）。
export function unknownLockOp(op) { return `未知 op="${op ?? ''}"：用 "acquire" 或 "release"（查看活动锁用只读 lock_list）。` }
export const MISSING_FROM_SHORT = '缺少 from。' // lock release 专用（与 MISSING_FROM_ALIAS 是不同变体，别并）
export function illegalResource(msg) { return `非法 resource：${msg}` } // lock acquire/release 共用
// lock_list：空态 / 活动锁头 / 行格式（含 note 可选支）。
export const NO_ACTIVE_LOCKS = '当前没有活动的资源锁。'
export const ACTIVE_LOCKS_HEAD = '活动资源锁：' // 接 currentTimeAnchor(now) 之后
export function lockListLine(resource, holder, state, note) {
  return `- ${resource} ← ${holder}（${state}${note ? `；${note}` : ''}）`
}

// ── send-core 报错（group B2；mcp-server/ratelimit/request-reply.test 触发，server-outputs.test 逐字钉死）──
// **注意**：send 的 `缺少 from` 引导去 SessionStart 取别名，与 C2 的 MISSING_FROM_ALIAS 措辞不同——不同变体，别并。
export const MISSING_FROM_SEND = '缺少 from：请填入你在 SessionStart 收到的本会话别名。'
export const MISSING_TO_SEND = '缺少 to：填 "broadcast" 或某邻居别名。'
export function messageTooLong(len, max) { return `消息过长（${len}>${max} 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。` }
export function broadcastTooFrequent(wait, min) { return `广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。` }
export const SEND_SELF_FORBIDDEN = 'to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。'
export function targetOffline(to) { return `目标邻居 "${to}" 不在线或不存在；先用 list 查看。` }

// ── deliver formatMessages（group D；deliver.test 子串 + byte-pin 钉死）──
// **行格式是 C2 read(readLine) 的变体**：deliver 收件方用"你"（广播仍 BROADCAST_LABEL）、且带 expects_reply 尾标——
// 按 owner 决定分开不并（read 用真实 to、无 mark）。BROADCAST_LABEL/EXPECTS_REPLY_MARK 为真共享、复用上方常量。
export const SELF_RECIPIENT_LABEL = '你' // deliver 行内 m.to===本会话 的收件方显示名
export function deliverLine({ ref, from, to, label, replyRef, mark, body }) {
  const lab = label ? ` · ${label}` : ''
  const reply = replyRef ? ` ↩#${replyRef}` : ''
  return `[#${ref} ${from}→${to}${lab}${reply}${mark}] ${body}`
}
export function deliveryBatchHead(now) { return `📨 来自邻居的新消息（当前 ${nowStamp(now)}）：` }

// ── watcher-run 输出（group E；watcher-run-output.test spawn 钉死 preexisting 分支 + 下方 unit-pin 钉死 timeout 子串）──
// lock-free "下一步"（timeout vs released 两子句；注：与 lockReacquireWarning/F on-post 的 lock-free 注入是不同变体，别并）。
export function lockFreeNextStep(why, resource, alias) {
  const head = why === 'timeout'
    ? '等锁超时（对方可能也在等 → 考虑改 broadcast 协调或换不冲突区段）；'
    : '锁可能已释放；'
  return `→ 下一步：${head}必须再调 lock(op="acquire", resource="${resource}", from="${alias}")，仅当返回 ✅ 才可进入该区段。`
}
// reply "下一步"（reply-arrived / responder-gone / timeout 三子句）。
export function replyNextStep(why) {
  const tail = why === 'reply-arrived' ? '应答已到，将随后自动注入，直接阅读处理。'
    : why === 'responder-gone' ? '对端已下线，无应答；自行决定重问 / 继续 / 放弃。'
    : '等待超时，暂无应答；自行决定重问 / 继续 / 放弃。'
  return `→ 下一步：${tail}`
}
export const REPLY_PREVIEW_HEAD = '—— 应答预览 ——' // 接 \n + 各 `${from}: ${body}` 行
export function unreadPreviewHead(count) { return `—— 未读预览（${count} 条，正式投递仍由你下个动作的钩子完成）——` }
export const WATCHER_ALREADY_LIVE = 'neighbors watcher 已存活，跳过重复武装' // ambient 单例：被占则跳过
export const AMBIENT_REARM_INTRO = '⟳ 你被邻居消息（或保活超时）唤醒。处理完邻居消息后，请重新武装 watcher，以便下次 idle 仍能被唤醒：'
export function ambientRearmCmd(root, sid, alias) { return `   以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}` }

// ── on-post-tool-use 注入（group F；hook-post-tool-use.test 子串 + byte-pin 钉死）──
// lock-free resolved 注入。**坑：此 ⚠️ 串与 lockReacquireWarning 字节不同**——on-post 聚合多锁、无单一 resource 可插值，
// 故用通用占位 `resource=..., from=你的别名`、且无"（lock-maybe-free）"——独立常量、勿与 lockReacquireWarning/E 的 lockFreeNextStep 并。
export function lockProgressLine(resource, outcome) {
  return `• ${resource}（${outcome === 'timeout' ? '等待超时' : '可能已释放'}）`
}
export function lockProgressInjection(lockLines) {
  return `🔓 你在等的区段锁有进展：\n${lockLines.join('\n')}\n⚠️ 被唤醒只表示“可以再试”、你**仍未持有**——必须再次 lock(op="acquire", resource=..., from=你的别名)，仅当返回 ✅ 才可进入该区段。`
}
// reply 超时注入（另一支，独立存）。
export const REPLY_TIMEOUT_INJECTION = '⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。'
// needArm（旧 agent 模式）re-arm 提醒——前缀【watcher 未武装】…与 E 的 ambientRearmCmd 不同，独立函数。
export function watcherNotArmedHint(root, sid, alias) {
  return `【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`
}

// ── on-session-start persona 注入（group G；hook-session-start.test byte-pin 钉死）──
// persona 工具清单各句（含 alias 的存函数、静态的存常量）+ 尾锚点（含 nowStamp）+ idle-arm（agent 模式）。
// PERSONA_REPLY_NOTE（上方）措辞已用户精炼，handler 仍在工具清单与尾锚点之间拼它。
export function personaIntro(alias) { return `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：` }
export const PERSONA_LIST = '`list` 查看在线邻居及其当前任务；'
export function personaSend(alias) { return `\`send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名，\`from\` 必须填 "${alias}"）；` }
export const PERSONA_STATUS = '`status` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；'
export const PERSONA_LOCK = '`lock`/`lock_list` 认领/查看区段锁，开工前避免与邻居改同一文件；'
export const PERSONA_READ = '`read` 手动翻看广播/私信历史（一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。'
export function personaStartAnchor(now) {
  return `（会话启动时间 ${nowStamp(now)}；list/read 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）`
}
// idle-arm（旧 agent 模式）：与 F 的 watcherNotArmedHint / E 的 ambientRearmCmd 前缀不同——独立函数。
export function personaIdleArmHint(root, sid, alias) {
  return `【idle 唤醒】为使你在等待用户输入（idle）时也能收到邻居消息，请立刻用后台任务武装 watcher：` +
    `以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}` +
    `  。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。`
}

// ── channel-server 报错（group H；channel-server.test byte-pin 钉死）──
// reply 别名懒解析超预算时抛此（pump 复用 formatMessages，随 group D 已单点化）。
export const CHANNEL_ALIAS_NOT_READY = '本会话别名尚未就绪，请稍后重试。'

// 全部 A–H 组完成：所有 inline agent/用户面文本已单点化进本文件（option 2）。
