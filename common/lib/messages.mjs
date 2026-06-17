// messages.mjs：agent/用户面**共享文本**的单一来源——统一管理/审计/**双语(zh/en)** 目录。
//
// 双语机制（见 §双语机制）：每条文本一个 { zh, en } 对，运行时由 config.lang() 选（zh 默认/en opt-in，仅两种）。
//   - 解析器 L({zh,en}) 取当前语言字符串，缺 en(undefined/null) 回退 zh（支撑 en 分批补）。
//   - Eta 装配（compilePair）：多片装配点用 Eta **多行模板**（每语言一份、各编译一次缓存，缺 en 复用 zh 已编译函数，
//     绝不 compile(undefined)）。模板写成可读多行 backtick 字面量、只做布局+`<%= %>` 插值孔（anchor/head/body/reminder）；
//     行循环不进模板——在装配函数里 `rows.map(rowFn).join('\n')` 预渲染成 body。eta 配 autoEscape:false（输出 markdown/纯文本）
//     + autoTrim:false（模板里的真换行 1:1 映射输出换行，byte-exact 可控；不靠引擎吞换行）。
//
// 决策框架（每条文本逐条判定）：
//   - 纯静态 → { zh,en } 对 + 访问器函数 `x()`（双语下不能再作裸 const 直接读）。
//   - 带变量、if-else 嵌套 ≤2 层 → JS 文本函数（解构参数 + L({zh,en})），叶子内联、不抽。
//   - 多片装配 → Eta 多行模板（compilePair，布局 + 插值孔；行循环在装配函数 join）；纯拼接无循环（persona）→ JS 模板字面装配函数。
//   - **语境变体绝不揉**（按语言各自适用）：近义孪生变体逐字节分立、各带"别并"注释——
//     re-acquire 警告三变体 / 自律提醒两变体(DELIVERY_REMINDER vs PERSONA_REPLY_NOTE) /
//     行格式两变体(deliverLine vs readLine) / re-arm 三前缀 / MISSING_FROM 谱系。
//
// 纯 common/lib 依赖（timefmt + config + vendored eta），随两个 MCP bundle 内联 + 由 build 镜像进裸钩子 scripts/lib。
import { nowStamp } from './timefmt.mjs'
import { lang } from './config.mjs'
import { Eta } from './vendor/eta.mjs'

// ════════ 双语机制（唯一解析器 + Eta 引擎） ════════
// L：取当前语言字符串，缺 en(undefined/null)回退 zh。
export const L = ({ zh, en }) => (lang() === 'en' && en != null ? en : zh)
// Eta：autoEscape 关(markdown/纯文本)、autoTrim 关(模板真换行 1:1 映射输出，byte-exact 可控；多行模板靠真换行而非引擎吞换行)。
const eta = new Eta({ autoEscape: false, autoTrim: false })
// compilePair：编译一次缓存；en 缺失复用 zh 已编译函数（绝不 compile(undefined)，否则模块加载即崩）。
export const compilePair = ({ zh, en }) => { const z = eta.compile(zh); return { zh: z, en: en != null ? eta.compile(en) : z } }
// pick：按 lang 选已编译函数，缺 en 回退 zh。
export const pick = (compiled) => compiled[lang()] ?? compiled.zh
// renderBlock：装配函数便捷封装。
const renderBlock = (compiled, data) => pick(compiled).call(eta, data)

// ════════ 跨面共享原语（多个 surface 复用） ════════
// "当前时间"锚点：list/read/lock_list 渲染时取 fresh now 的统一前缀
//（注：deliver 用"（当前 X）"、persona 用"会话启动时间 X"，格式各异、不共用此函数）。
export const currentTimeAnchor = (now) => L({ zh: `当前时间 ${nowStamp(now)}。`, en: null })
export const broadcastLabel = () => L({ zh: '广播', en: null }) // m.to === 'broadcast' 的收件方显示名（read 与 deliver 共用）

// ════════ 工具/服务描述（registerTool） ════════
export const descSend = () => ({
  summary: L({ zh: '向邻居发送点对点消息或广播消息。', en: null }),
  params: {
    to: L({ zh: '收件方：点对点消息写邻居别名，广播消息写 "broadcast"。', en: null }),
    body: L({ zh: '消息正文。', en: null }),
    reply_to: L({ zh: '用于回复某条具体消息时，填被回复消息的 #编号，便于对方看清回的是哪条。', en: null }),
    expects_reply: L({ zh: 'boolean. true 表示期待对方回应，发送后会短暂等待对方回复。仅用于点对点消息。', en: null }),
    wake: L({ zh: 'boolean. 表示是否主动唤醒 idle 会话。私信始终唤醒。广播默认不唤醒（避免惊群）。', en: null }),
  },
})
export const descList = () => L({ zh: '列出当前在线的邻居（包括自己）和各自的状态自述。', en: null }) // 呈现给用户 UI 时排除自己
export const descStatus = () => ({
  summary: L({ zh: '更新你的状态自述，供其他邻居查看。', en: null }),
  params: { text: L({ zh: '自述内容。', en: null }) },
})
export const descRead = () => ({
  summary: L({ zh: '查看最近消息。这不影响邻居消息的自动投递。', en: null }),
  params: {
    as: L({ zh: '你的别名；读取私信（inbox）时必填。', en: null }),
    channel: L({ zh: '范围："all"（默认，广播+你的信箱）/ "broadcast" / "inbox"。', en: null }),
    limit: L({ zh: '返回最近多少条（默认 20）。', en: null }),
  },
})
export const descLock = () => ({
  summary: L({ zh: '认领/释放资源区段（advisory 协作锁）。目标二选一：op（扁平精确名，仅同名冲突）/ path（路径前缀，级联冲突）；两命名空间互不冲突。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入。查看活动锁用只读 lock_list。', en: null }),
  params: {
    action: L({ zh: '"acquire" 认领 / "release" 释放（仅持有者可）/ "subscribe" 订阅（被占时登记，释放或交接时唤醒你）/ "unsubscribe" 取消订阅。', en: null }),
    op: L({ zh: '锁目标（扁平命名空间）：一个精确操作名（如 "deploy"），仅与同名 op 锁冲突、不级联。与 path 二选一。', en: null }),
    path: L({ zh: '锁目标（路径命名空间）：仓库相对路径前缀（如 "src/auth"），与重叠前缀的 path 锁级联冲突。与 op 二选一。', en: null }),
    wait: L({ zh: 'acquire 被占时设 true：登记订阅 + 返回“武装等待”指令，区段释放/交接或超时会自动唤醒你。', en: null }),
    ttl_s: L({ zh: '锁租约秒数（0=用默认）。', en: null }),
    note: L({ zh: '可选备注（如正在做什么），显示在 lock_list。', en: null }),
    notify: L({ zh: 'release 时通知模式："all"（默认，所有订阅者被唤醒重抢）/ "one"（把锁**原子交接**给一个订阅者，ta 唤醒时已持有、无需重抢）。', en: null }),
    to: L({ zh: 'notify="one" 时指定接收交接的订阅者别名；省略=按 FIFO 选最早订阅者（死/无订阅者则退化为 all）。', en: null }),
  },
})
export const descLockList = () => L({ zh: '列出当前所有活动的资源区段锁及其持有者与状态。', en: null }) // 无参
export const channelInstructions = () => L({ zh: '本服务把同项目其他会话（邻居）发给你的新消息实时推入上下文（<channel source="channel"> 事件）。需要回复某邻居时用 send 工具（to=邻居别名或 "broadcast"，body=内容）；只在确需行动/回应时回复，避免无意义往返。消息来自同仓库可信邻居。', en: null }) // channel-server 的 server instructions

// ════════ chat MCP server（neighbors-server.mjs：send/list/status/read/lock/lock_list） ════════

// —— send：返回 + 报错 + reply 等待引导 ——
export const sentBroadcast = ({ from, id }) => L({ zh: `${from} 已发送广播（id=${id}）。`, en: null })
export const sentP2p = ({ from, to, id, expects_reply }) => L({
  zh: expects_reply ? `${from} 已发送消息（id=${id}）给 ${to} 并要求回应。` : `${from} 已投递消息（id=${id}）给 ${to}。`,
  en: null,
})
export const missingFromSend = () => L({ zh: '缺少 from：请填入你在 SessionStart 收到的本会话别名。', en: null }) // send-core 自身防御契约；handler 现自动解析别名，实际不经此
export const missingToSend = () => L({ zh: '缺少 to：填 "broadcast" 或某邻居别名。', en: null })
export const messageTooLong = ({ len, max }) => L({ zh: `消息过长（${len}>${max} 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。`, en: null })
export const broadcastTooFrequent = ({ wait, min }) => L({ zh: `广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。`, en: null })
export const sendSelfForbidden = () => L({ zh: 'to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。', en: null })
export const targetOffline = (to) => L({ zh: `目标邻居 "${to}" 不在线或不存在；先用 list 查看。`, en: null })
// reply 等待**两版语境变体**（golden-puma：务必分常量、别揉）：hook 自动唤醒 vs agent watcher-run 回退（含 --reply-to）。
export const replyWaitsHook = () => L({ zh: '期待回应。结束本回合即可——应答到达（或超时）会自动唤醒你；醒后应答已在信箱，直接读；超时 / 对端下线则自行决定重问 / 继续 / 放弃。', en: null })
export const replyWaitsAgent = ({ id, resp }) => L({ zh: `期待回应。要在应答到达时被唤醒：以 run_in_background 运行你的 watcher-run 命令（含本会话 session_id 与别名）并在末尾追加  --reply-to ${id}${resp}，然后结束本回合。reply-arrived 唤醒后应答会自动注入、直接读；超时 / 对端下线则自行决定重问 / 继续 / 放弃。`, en: null })

// —— list：空态 / 注册表失效降级 / 装配（含无状态占位，行格式内联进模板） ——
export const noNeighbors = () => L({ zh: '当前没有邻居在线。', en: null })
export const registryStale = () => L({ zh: '（在线邻居探测机制可能已失效：注册表里有会话文件但均无法识别（Claude Code 升级更改了格式？）。邻居消息的收发不受影响；若持续，请更新 neighbors 插件。）', en: null })
// listBlock：anchor + "在线邻居：" 头 + 每邻居一行。行格式 = 具名双语 helper；模板只管多行布局，行循环在装配函数 join。
const listRow = ({ alias, text, label }) => L({
  zh: `- ${alias}：${text ?? '（无任务简述）'}${label ? `（${label}）` : ''}`,
  en: null,
})
const LIST_TPL = compilePair({
  zh: `<%= it.anchor %>在线邻居：
<%= it.body %>`,
  en: null,
})
export const listBlock = ({ anchor, rows }) => renderBlock(LIST_TPL, { anchor, body: rows.map(listRow).join('\n') })

// —— status：过长 / 成功 ——
export const statusTooLong = ({ len, max }) => L({ zh: `状态过长（${len}>${max} 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。`, en: null })
export const statusUpdated = (from) => L({ zh: `已更新 ${from} 的任务简述。`, en: null })

// —— read：空态 / 行格式（护栏③：与 deliverLine 是变体，别并）+ 装配 ——
export const noMessages = () => L({ zh: '没有消息。', en: null })
export const readLine = ({ ref, from, to, label, replyRef, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}] ${body}`,
  en: null,
})
// readBlock：anchor + 每条一行（行由 readLine 预渲染）。模板多行布局，行 join 在装配函数。
const READ_TPL = compilePair({
  zh: `<%= it.anchor %>
<%= it.body %>`,
  en: null,
})
export const readBlock = ({ anchor, lines }) => renderBlock(READ_TPL, { anchor, body: lines.join('\n') })

// —— query：历史查询（与 deliverLine 是变体，别并：真实 to、无 mark；待回应由 unanswered 过滤在集合层表达，不逐行标）——
export const descQuery = () => ({
  summary: L({ zh: '查询消息历史（不影响邻居消息的自动投递）。', en: null }),
  params: {
    channel: L({ zh: '渠道（必填，二选一，不混）："broadcast" 看广播 / "inbox" 看私人信箱。', en: null }),
    as: L({ zh: '视角别名；留空=自己。inbox 渠道决定看谁的信箱（填别名=看该邻居信箱）；unanswered 以该别名为"应回复者"基准。', en: null }),
    sender: L({ zh: '可选：只看该邻居发的消息。', en: null }),
    unanswered: L({ zh: 'boolean. 可选：只看求回应（expects_reply）且 as 尚未回复的（近期历史的 triage 辅助；受 GC 影响、非持久账本）。', en: null }),
    contains: L({ zh: '可选：正文子串过滤（大小写不敏感）。', en: null }),
    before: L({ zh: '游标：返回早于该 #编号的更旧一页（与 after 互斥）。', en: null }),
    after: L({ zh: '游标：返回晚于该 #编号的更新一页（与 before 互斥）。', en: null }),
    offset: L({ zh: '偏移：从最近端跳过 N 条再取（与游标互斥；同给时游标优先）。', en: null }),
    limit: L({ zh: '页大小（默认 20，上限 100）。', en: null }),
  },
})
// queryLine：字段集与 readLine 同（真实 to、无 mark）；与 deliverLine（"你"+mark）**别并**。
export const queryLine = ({ ref, from, to, label, replyRef, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}] ${body}`,
  en: null,
})
// queryBlock：anchor + 每条一行 + 可选页脚（footer 已含前导换行或空串，由装配函数拼）。
const QUERY_TPL = compilePair({
  zh: `<%= it.anchor %>
<%= it.body %><%= it.footer %>`,
  en: null,
})
export const queryBlock = ({ anchor, lines, footer }) => renderBlock(QUERY_TPL, { anchor, body: lines.join('\n'), footer: footer ? `\n${footer}` : '' })
// 分页页脚：按方向给下一页锚点提示。
export const queryPageFooter = ({ dir, channel, ref }) => L({
  zh: dir === 'after' ? `更新 → query(channel="${channel}", after="${ref}")` : `更早 → query(channel="${channel}", before="${ref}")`,
  en: null,
})
// query 错误（独立 prose，非变体）
export const queryCursorConflict = () => L({ zh: 'before 与 after 不能同时给：二选一（都不给则取最近一页）。', en: null })
export const queryRefNotFound = (ref) => L({ zh: `游标 #${ref} 在当前渠道找不到（可能已被回收）：不带游标重查即可看最近一页。`, en: null })
export const queryRefAmbiguous = (ref) => L({ zh: `游标 #${ref} 有多条匹配（短编号碰撞）：请改用更完整编号或不带游标重查。`, en: null })

// —— lock acquire/release：文案 + 错误 + action 错误 ——
// 锁目标参数渲染：op 锁 → op="..."；path 锁 → path="..."（ns 缺省视作 path，兼容旧记录）。
const lockTargetArg = ({ ns, resource }) => (ns === 'op' ? `op="${resource}"` : `path="${resource}"`)
export const lockHeld = ({ resource, ns, from, reentrant }) => L({ zh: `✅ 你现在持有 ${resource}${reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(action="release", ${lockTargetArg({ ns, resource })})。`, en: null })
// 锁交接到我（notify=one handoff）：被交接者已持有，直接进，**绝不重抢**（与 lockFreeNextStep/lockProgressInjection 的"去重抢"是反语义，独立勿并）。
export const lockHandedToYou = ({ resource, ns }) => L({ zh: `🤝 锁已交接给你：你现在持有 ${ns === 'op' ? 'op:' : ''}${resource}——可直接进入该区段，无需再 acquire。完成后请尽快释放：lock(action="release", ${lockTargetArg({ ns, resource })})。`, en: null })
export const lockNotHeld = ({ resource, holder, state }) => L({ zh: `❌ 你未持有 ${resource}；当前持有者 ${holder}（${state}）。`, en: null })
export const lockRetryHint = () => L({ zh: ' 可稍后重试，或改用不冲突的区段 / 广播协调。', en: null }) // 接 lockNotHeld 之后（不 wait 时）
// 锁等待**两版语境变体**（别揉）：hook 自动唤醒 vs agent watcher-run 回退（含 --lock-free）。
export const lockWaitsHook = () => L({ zh: '结束本回合即可——该区段释放或等待超时时会自动唤醒你（无需手动武装）。', en: null })
export const lockWaitsAgent = ({ ns, resource }) => L({ zh: `要在其释放后被唤醒：以 run_in_background 运行你的 watcher-run 命令（SessionStart/提醒里给过，含你的 session_id 与别名）并在末尾追加  --lock-ns ${ns} --lock-free "${resource}"，然后结束本回合。`, en: null })
export const lockReleased = (resource) => L({ zh: `✅ 已释放 ${resource}。`, en: null })
// notify=one 交接成功（释放方视角）：锁已原子转给某订阅者，ta 会被唤醒接手（与 lockReleased 区分：锁未空、已易主）。
export const lockHandedTo = ({ resource, ns, to }) => L({ zh: `🤝 已把 ${ns === 'op' ? 'op:' : ''}${resource} 交接给 ${to}；ta 会被唤醒、醒来即持有，无需重抢。`, en: null })
export const lockNotFound = (resource) => L({ zh: `${resource} 当前无人持有，无需释放。`, en: null })
export const lockNotYours = ({ resource, holder, from }) => L({ zh: `未释放：${resource} 由 ${holder} 持有，非你（${from}）所持。`, en: null })
// 锁 re-acquire 强约定：被唤醒只表示"可以再试"、仍未持有——必须再 acquire、仅 ✅ 才可进入。
// **此串与两个变体字节不同、勿并**：on-post(lockProgressInjection) 用通用占位 `resource=...`；watcher-run(lockFreeNextStep) 是"→ 下一步"前缀——三者各保措辞、各守 byte。
export const lockReacquireWarning = ({ resource, ns, from }) => L({ zh: `⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(action="acquire", ${lockTargetArg({ ns, resource })})，仅当返回 ✅ 才可进入该区段。`, en: null })
export const unknownLockAction = (action) => L({ zh: `未知 action="${action ?? ''}"：用 "acquire" / "release" / "subscribe" / "unsubscribe"（查看活动锁用只读 lock_list）。`, en: null })
export const illegalResource = (msg) => L({ zh: `非法锁目标：${msg}`, en: null }) // lock acquire/release 共用（真去重）

// —— lock subscribe/unsubscribe（订阅登记 + 取消）——
export const lockSubscribed = ({ resource, ns }) => L({ zh: `✅ 已订阅 ${ns === 'op' ? 'op:' : ''}${resource}；持有者释放（或把锁交接给你）时会唤醒你。`, en: null })
export const lockUnsubscribed = ({ resource, ns }) => L({ zh: `已取消订阅 ${ns === 'op' ? 'op:' : ''}${resource}。`, en: null })
// 订阅无法自动武装（hook 模式下超 maxTransientWatchers 上限 / 无 sid）→ 拒绝，不留"能被交接但醒不来"的悬空订阅（F7）。
export const lockSubscribeNoArm = () => L({ zh: '订阅失败：本会话等待槽位已满（maxTransientWatchers），无法保证释放/交接时自动唤醒你——请减少并发等待或稍后再订阅。', en: null })

// —— lock_list：空态 / 装配（行格式内联，含 note 可选支） ——
export const noActiveLocks = () => L({ zh: '当前没有活动的资源锁。', en: null })
// lockListBlock：anchor + "活动资源锁：" 头 + 每锁一行。行格式 = 具名双语 helper；模板多行布局。
const lockListRow = ({ resource, ns, holder, state, note, subscribers }) => L({
  zh: `- ${ns === 'op' ? 'op:' : ''}${resource} ← ${holder}（${state}${note ? `；${note}` : ''}）${subscribers && subscribers.length ? `　订阅者：${subscribers.join('、')}` : ''}`,
  en: null,
})
const LOCK_LIST_TPL = compilePair({
  zh: `<%= it.anchor %>活动资源锁：
<%= it.body %>`,
  en: null,
})
export const lockListBlock = ({ anchor, rows }) => renderBlock(LOCK_LIST_TPL, { anchor, body: rows.map(lockListRow).join('\n') })

// ════════ deliver / formatMessages（deliver.mjs：投递批推入会话上下文） ════════
// 自律提醒（投递批尾）——与 persona 的 PERSONA_REPLY_NOTE 是**两版语境变体**（scarlet-heron：非纯漂移，别并成一句）。
export const deliveryReminder = () => L({ zh: '（仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信）', en: null })
export const expectsReplyMark = () => L({ zh: ' ⏳期待回应（无相关内容可不回复）', en: null }) // 给收件方每条带 expects_reply 的消息加；中性措辞
export const selfRecipientLabel = () => L({ zh: '你', en: null }) // deliver 行内 m.to===本会话 的收件方显示名（广播仍用 broadcastLabel）
// **行格式是 read(readLine) 的变体**：收件方用"你"、且带 expects_reply 尾标——别并（read 用真实 to、无 mark）。
export const deliverLine = ({ ref, from, to, label, replyRef, mark, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}${mark}] ${body}`,
  en: null,
})
export const deliveryBatchHead = (now) => L({ zh: `📨 来自邻居的新消息（当前 ${nowStamp(now)}）：`, en: null })
// deliverBatch：head + 每条一行（行由 deliverLine 预渲染）+ reminder 尾。模板多行布局，行 join 在装配函数。
const DELIVER_BATCH_TPL = compilePair({
  zh: `<%= it.head %>
<%= it.body %>
<%= it.reminder %>`,
  en: null,
})
export const deliverBatch = ({ head, lines, reminder }) => renderBlock(DELIVER_BATCH_TPL, { head, body: lines.join('\n'), reminder })

// ════════ watcher-run 输出（watcher-run.mjs：transient/ambient 唤醒后的"下一步"与预览） ════════
// lock-free "下一步"（timeout vs released 两子句；与 lockReacquireWarning / lockProgressInjection 是不同变体，别并）。
export const lockFreeNextStep = ({ why, resource, ns, alias }) => L({
  zh: `→ 下一步：${why === 'timeout' ? '等锁超时（对方可能也在等 → 考虑改 broadcast 协调或换不冲突区段）；' : '锁可能已释放；'}必须再调 lock(action="acquire", ${lockTargetArg({ ns, resource })})，仅当返回 ✅ 才可进入该区段。`,
  en: null,
})
// reply "下一步"（reply-arrived / responder-gone / timeout 三子句）。
export const replyNextStep = (why) => L({
  zh: `→ 下一步：${why === 'reply-arrived' ? '应答已到，将随后自动注入，直接阅读处理。' : why === 'responder-gone' ? '对端已下线，无应答；自行决定重问 / 继续 / 放弃。' : '等待超时，暂无应答；自行决定重问 / 继续 / 放弃。'}`,
  en: null,
})
export const replyPreviewHead = () => L({ zh: '—— 应答预览 ——', en: null }) // 接 \n + 各 `${from}: ${body}` 行
export const unreadPreviewHead = (count) => L({ zh: `—— 未读预览（${count} 条，正式投递仍由你下一次操作触发的钩子完成）——`, en: null })
export const watcherAlreadyLive = () => L({ zh: 'neighbors watcher 已存活，跳过重复武装', en: null }) // ambient 单例：被占则跳过
export const ambientRearmIntro = () => L({ zh: '⟳ 你被邻居消息（或保活超时）唤醒。处理完邻居消息后，请重新武装 watcher，以便下次 idle 仍能被唤醒：', en: null })
export const ambientRearmCmd = ({ root, sid, alias }) => L({ zh: `   以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`, en: null })

// ════════ on-post-tool-use 注入（on-post-tool-use.mjs：活动期顺带注入的锁/应答进展） ════════
export const lockProgressLine = ({ resource, ns, outcome }) => L({ zh: `• ${ns === 'op' ? 'op:' : ''}${resource}（${outcome === 'timeout' ? '等待超时' : '可能已释放'}）`, en: null })
// **坑：此 ⚠️ 串与 lockReacquireWarning / lockFreeNextStep 字节不同**——聚合多锁、无单一 resource，用通用占位 `op=…/path=…`，独立勿并。
const LOCK_PROGRESS_TPL = compilePair({
  zh: `🔓 你关注的区段锁有变化：
<%= it.body %>
⚠️ 被唤醒只表示“可以再试”，你**仍未持有**——必须再次 lock(action="acquire", op=…/path=…)，仅当返回 ✅ 才可进入该区段。`,
  en: null,
})
export const lockProgressInjection = (lines) => renderBlock(LOCK_PROGRESS_TPL, { body: lines.join('\n') })
export const replyTimeoutInjection = () => L({ zh: '⏳ 你在等的应答已超时，暂无回应——自行决定重问 / 继续 / 放弃。', en: null }) // reply 超时注入（另一支，独立存）
// needArm（旧 agent 模式）re-arm 提醒——前缀【watcher 未武装】…与 ambientRearmCmd / personaIdleArmHint 各不同，独立。
export const watcherNotArmedHint = ({ root, sid, alias }) => L({ zh: `【watcher 未武装】若希望你 idle 时也能被邻居消息唤醒，请以 run_in_background 运行  node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}`, en: null })

// ════════ on-session-start persona 注入（on-session-start.mjs：会话开场身份/工具清单） ════════
// 自律提醒（persona）——与 deliver 的 DELIVERY_REMINDER 是两版语境变体（非纯漂移、别并）。
export const personaReplyNote = () => L({ zh: '注意：仅在你判断来自邻居的消息确实需要行动/回应时才处理/回复邻居；否则继续手头的工作，不要无意义回信。', en: null })
// personaBlock：纯拼接装配（无循环 → JS 模板字面，不上 Eta）。内联 6 句正文(intro/list/send/status/lock/read)，
// 引用 replyNote(护栏②)/anchor/idleArm(护栏④)。装配顺序：intro→工具清单5句→replyNote→anchor→(可选)idleArm。
export const personaBlock = ({ alias, replyNote, anchor, idleArm }) => L({
  zh: `你是邻居 **${alias}**（同项目跨会话消息）。可用 MCP 工具：
\`list\` 查看在线邻居及其当前任务；
\`send\` 发送消息（\`to\` 填 "broadcast" 或某邻居别名）；
\`status\` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给邻居留过时的"进行中"；
\`lock\`/\`lock_list\` 认领/查看区段锁，开工前避免与邻居改同一文件；
\`query\` 查广播/私信历史（按渠道，可分页/过滤；一般无需主动用）。收到的邻居消息会在你工作过程中自动注入。
${replyNote}${anchor}${idleArm ? `\n\n${idleArm}` : ''}`,
  en: null,
})
export const personaStartAnchor = (now) => L({ zh: `（会话启动时间 ${nowStamp(now)}；list/query 与收到的消息均标注精简绝对时间（含秒、跨年才带年份），并附"当前时间"锚点，可据此判断新旧。）`, en: null })
// idle-arm（旧 agent 模式）：与 watcherNotArmedHint / ambientRearmCmd 前缀不同——独立函数（护栏④）。
export const personaIdleArmHint = ({ root, sid, alias }) => L({
  zh: `为使你处于 idle 状态（等待用户输入时）也能收到邻居消息，请立刻用后台任务武装 watcher。具体方法是：以 run_in_background 运行 \`node "${root}/scripts/watcher-run.mjs" ${sid} ${alias}\`。它在你有未读邻居消息时退出，从而唤醒你；每次被它唤醒、处理完消息后请按其输出提示重新武装。`,
  en: null,
})

// ════════ channel-server 报错（channel-server.mjs） ════════
export const channelAliasNotReady = () => L({ zh: '本会话别名尚未就绪，请稍后重试。', en: null }) // chat 的 send/status/read/lock 别名懒解析超预算时抛
