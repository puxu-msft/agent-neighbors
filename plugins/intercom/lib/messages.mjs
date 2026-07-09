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
//     行格式两变体(deliverLine vs queryLine) / re-arm 三前缀 / MISSING_FROM 谱系。
//
// 纯 lib 依赖（timefmt + config + vendored eta，无第三方包），故 MCP server 与裸钩子 scripts 均可直接导入。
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
// "当前时间"锚点：list/query 渲染时取 fresh now 的统一前缀
//（注：deliver 用"（当前 X）"、persona 用"会话启动时间 X"，格式各异、不共用此函数）。
export const broadcastLabel = () => L({ zh: '广播', en: null }) // m.to === 'broadcast' 的收件方显示名（query 与 deliver 共用）
// markdown 层级标题（list/list_rooms/query 概览/查询接口共用）：
//   - mdHeading：每次工具调用一个顶层 `## <标题> · <时间戳>`（标题由调用方按语言预选、传 localized 串；## / · 语言中性，故不再 L 包裹）。
//   - mdSubHeading：list 内部多区块的 `### <区块名>`。层级靠 markdown 标题，行靠列表（- ）+ 行内 **粗体**/`代码`/_斜体_ 表达。
export const mdHeading = (title, now) => `## ${title} · ${nowStamp(now)}`
export const mdSubHeading = (title) => `### ${title}`

// ════════ 工具/服务描述（registerTool） ════════
export const descSend = () => ({
  summary: L({ zh: '向同伴发送点对点消息或广播消息。', en: null }),
  params: {
    to: L({ zh: '收件方：点对点写同伴别名或会话 sid（可加 @ 前缀，如 "@amber-fox" / "@<sid>"），广播写 "broadcast"，聊天室写 "#房间名"。', en: null }),
    message: L({ zh: '消息正文。', en: null }),
    reply_to: L({ zh: '用于回复某条具体消息时，填被回复消息的 #编号，便于对方看清回的是哪条。', en: null }),
    expects_reply: L({ zh: 'boolean. true 表示期待对方回应（仅线程化标记，便于对方看清你在等回复）；发完即结束本回合、不阻塞等待。仅用于点对点消息——私信默认就会唤醒对方（见 wake），故期待回应的私信对方会被唤醒看到并回应；若特意不想打断可显式 wake:false。对方的回复也按其自身 wake 到达。', en: null }),
    wake: L({ zh: 'boolean. 是否唤醒 idle 接收方。**默认按目标分**：私信默认唤醒（true——定向单收件人，立刻送达、无惊群之虞）；广播/房间默认不唤醒（false——多收件人，避免惊群）。绝大多数情况用默认即可。**何时显式覆盖**：私信里设 wake:false 发不打断对方的背景 FYI（对方下次活动时由钩子投递、不丢）；广播/房间里设 wake:true 立刻唤醒全体在线收件人（慎用——会惊群）。', en: null }),
    from: L({ zh: '以你持有的哪个别名发送（仅限自有别名，含接管来的名）。省略时：回复消息默认用被回复消息当初投给的那个名（让对方无缝），否则用你的主名。只改展示发送名、不改内部身份（self-skip 仍按你真实会话）。', en: null }),
  },
})
export const descRelease = () => ({
  summary: L({ zh: '主动放弃你持有的一个别名（把它让出去，供他人认领/讨回）。仅能释放你自己持有的名；释放主名则你换用其余名（若无则下次活动重新分配）。', en: null }),
  params: { alias: L({ zh: '要释放的别名（须你当前持有，可加 @ 前缀）。', en: null }) },
})
export const descList = () => L({ zh: '一站式态势概览：在线同伴及其状态自述 + 待处理消息（未读私信/房间消息计数、其中期待回应数、最近 3 条及其 #短号，只读不动游标，无未读则略） + 当前活动资源锁（持有者/存活态/订阅者，无锁则略） + 我加入的房间（含项目室）。', en: null }) // 呈现给用户 UI 时排除自己
export const descStatus = () => ({
  summary: L({ zh: '更新你的状态自述，供其他同伴查看；并可设主名。', en: null }),
  params: {
    text: L({ zh: '自述内容（可选——只设主名时可省略）。', en: null }),
    primary: L({ zh: '把主名（路由展示 + send 默认发送名的锚点）设为你持有的某个别名（仅限自有，含接管来的名）。用于把接管来的名转正为主身份。', en: null }),
  },
})
export const descLock = () => ({
  summary: L({ zh: '认领/释放资源区段（advisory 协作锁）。目标二选一：op（扁平精确名，仅同名冲突）/ path（路径前缀，级联冲突）；两命名空间互不冲突。返回以 ✅/❌ 明示是否持有——仅 ✅ 才可进入。查看活动锁用只读 list。', en: null }),
  params: {
    action: L({ zh: '"acquire" 认领 / "release" 释放（仅持有者可）/ "subscribe" 订阅（被占时登记，登记即返回不阻塞；持有者释放或交接时经 channel 唤醒你）/ "unsubscribe" 取消订阅。', en: null }),
    op: L({ zh: '锁目标（扁平命名空间）：一个精确操作名（如 "deploy"），仅与同名 op 锁冲突、不级联。与 path 二选一。', en: null }),
    path: L({ zh: '锁目标（路径命名空间）：仓库相对路径前缀（如 "src/auth"），与重叠前缀的 path 锁级联冲突。与 op 二选一。', en: null }),
    wait: L({ zh: 'acquire 被占时设 true：**同步阻塞**等待该区段释放/交接给你，可获取即自动尝试并返回 ✅；被抢先返回 ❌「可重试」。默认无自定超时——同步阻塞至获取/交接或被 CC 取消（超时/中断，订阅自动清理）；上限交给 CC 的 MCP 调用超时。若需长期等待，可在后台任务里运行并用 TaskOutput 轮询。', en: null }),
    ttl_s: L({ zh: '锁租约秒数（0=用默认）。', en: null }),
    note: L({ zh: '可选备注（如正在做什么），显示在 list 的活动资源锁区块。', en: null }),
    notify: L({ zh: 'release 时通知模式："all"（默认，所有订阅者被唤醒重抢）/ "one"（把锁**原子交接**给一个订阅者，ta 唤醒时已持有、无需重抢）。', en: null }),
    to: L({ zh: 'notify="one" 时指定接收交接的订阅者（同伴别名或会话 sid，可加 @ 前缀）；省略=按 FIFO 选最早订阅者（死/无订阅者则退化为 all）。', en: null }),
  },
})
export const channelInstructions = () => L({ zh: '本服务把同项目其他同伴发给你的新消息实时推入上下文（<channel source="channel"> 事件）。需要回复某个同伴时用 send 工具（to=同伴别名或会话 sid（可加 @ 前缀）或 "broadcast"，message=内容）；只在确需行动/回应时回复，避免无意义往返。消息来自同仓库可信同伴。', en: null }) // channel-server 的 server instructions

// channel 自检探针内容（纯正向、窄口径）：模型收到即自证"channel 实时接收就绪"；没收到不推任何结论
// （见 docs/specs/2026-07-09-channel-self-probe-design.md §3）。唯一标记 ⟦intercom:channel-ready⟧ 便于辨认非同伴消息。
export const selfProbeReady = () => L({
  zh: '⟦intercom:channel-ready⟧ channel 实时接收就绪：本会话已启用 intercom 实时推送，同伴的唤醒消息可在你空闲时实时送达。这是一次性正向自检，供你静默自知此能力、无需向用户汇报。',
  en: null,
})

// ════════ chat MCP server（intercom-server.mjs：send/list/status/query/lock） ════════

// —— send：返回 + 报错 + reply 等待引导 ——
// 广播/房间回执带在线态 <online>/<count>：count=房间成员总数，online=其中当前在线者（与 list 同口径，按 members SET 事实计数）。
export const sentBroadcast = ({ from, id, online, count }) => L({ zh: `${from} 已发送广播（id=${id}）；${online}/${count} 在线。`, en: null })
// p2p 回执标注收件人在线态。在线/离线均已投递（信箱按 sid 存）：在线即时送达，离线入队待其活动/会话恢复时由钩子送达。
export const sentP2p = ({ from, to, id, expects_reply, online }) => {
  const presence = online ? '在线' : '离线·入队待其恢复'
  return L({
    zh: expects_reply ? `${from} 已发送消息（id=${id}）给 ${to}（${presence}）并要求回应。` : `${from} 已投递消息（id=${id}）给 ${to}（${presence}）。`,
    en: null,
  })
}
export const missingFromSend = () => L({ zh: '缺少 from：请填入你在 SessionStart 收到的本会话别名。', en: null }) // send-core 自身防御契约；handler 现自动解析别名，实际不经此
export const sentRoom = ({ from, rid, id, online, count }) => L({ zh: `${from} 已发送到房间 #${rid}（id=${id}）；${online}/${count} 在线。`, en: null })
export const missingToSend = () => L({ zh: '缺少 to：填 "broadcast" / "#房间名" / 某同伴别名。', en: null })
export const messageTooLong = ({ len, max }) => L({ zh: `消息过长（${len}>${max} 字符）；请精简/拆分，或调高 MESSAGE_MAX_CHARS。`, en: null })
export const broadcastTooFrequent = ({ wait, min }) => L({ zh: `广播过于频繁：请再等约 ${wait}s（已设 ${min}s 最小间隔）；紧急可改用点对点。`, en: null })
export const sendSelfForbidden = () => L({ zh: 'to 不能是你自己（from）——点对点不能自发自收；自我备忘请用 status 或直接记录。', en: null })
export const targetOffline = (to) => L({ zh: `目标同伴 "${to}" 不在线或不存在；先用 list 查看。`, en: null })
// 身份输入（as/sender 等）解析失败：既非活别名也非已知会话 sid（与 targetOffline 谱系，按语境分用，别揉）。
export const unknownIdentity = (input) => L({ zh: `未知身份 "${input}"：既不是在线同伴的别名，也不是已知会话 sid；先用 list 查看在线同伴（别名或 sid 均可，可加 @ 前缀）。`, en: null })

// —— takeover：接管离线别名（spec §3.1）。工具描述 + 回执 + 报错 + 被接管者唤醒通知 ——
export const descTakeover = () => ({
  summary: L({ zh: '接管一个离线同伴持有的别名，使未来发给该别名的消息重路由到目标会话（仅重路由、不迁移历史消息——旧消息仍可经 query(as=老会话sid) 读）。常用于 worker 崩溃后让活会话顶上其名继续接活。', en: null }),
  params: {
    alias: L({ zh: '要接管的别名（须当前由一个**离线**会话持有；默认还须其认领已过 60s 启动宽限，可用 force 越过）。', en: null }),
    to: L({ zh: '接管后由谁持有该别名（同伴别名或会话 sid，可加 @ 前缀）：填自己=自己接管；填他人=替某活会话接管。目标必须在线。', en: null }),
    force: L({ zh: 'boolean. 越过 60s 启动宽限：默认只接管「离线且认领已逾 60s」的别名（防夺一个刚启动、beat 未写而暂显离线的健康会话）；force:true 则只要持有者离线即接管（操作者显式断言其确已死）。', en: null }),
  },
})
// 接管成功回执（outcome：taken=自己接管 / transferred=替他人接管 / claimed=该名本无人持有直接认领 / noop=目标已持有）。
export const sentTakeover = ({ alias, to, outcome, version }) => {
  const verb = outcome === 'noop' ? '已持有' : outcome === 'claimed' ? '认领' : '接管'
  return L({ zh: `${to} 已${verb}别名 "${alias}"（v${version}）；今后发给 "${alias}" 的消息将路由到 ${to}。`, en: null })
}
export const takeoverToOffline = (to) => L({ zh: `接管失败：目标 "${to}" 不在线——不能把别名指向离线会话（会变黑洞）。请指给一个在线会话。`, en: null })
export const takeoverHolderActive = (alias) => L({ zh: `接管失败：别名 "${alias}" 的持有者仍在线、或认领未过 60s 启动宽限。只接管确已离线的别名；若确信其已死，可用 force:true 越过宽限。`, en: null })
export const takeoverRace = (alias) => L({ zh: `接管失败：别名 "${alias}" 正被并发改动（认领/抢占竞态），未能落定。请重试。`, en: null })
// 被接管者唤醒通知（接管成功后 best-effort 私信目标，wake:true，仅作认知——names HASH 已在接管调用内同步更新）。
export const takeoverNotice = ({ alias, byAlias }) => L({ zh: `你现在还持有别名 "${alias}"（由 ${byAlias} 接管指派）。今后发给 "${alias}" 的消息会进你的信箱；如需查看该名易手历史可用 query 审计。`, en: null })
// 注：resume 对账「被夺名」通知文案在 identity.mjs 就地内联（identity 是钩子层可达，不引 messages.mjs 以保钩子裸层精简，见该处注）。
export const takeoverCapExceeded = ({ to, cap }) => L({ zh: `接管失败：${to} 已持有 ${cap} 个别名（上限 ${cap}）。先释放一个（release），或用 force:true 越过上限。`, en: null })
// send.from / status.primary 校验失败：指定的名不在你的持有名册。
export const sendFromNotOwned = (name) => L({ zh: `指定的发送名 "${name}" 不是你持有的别名——send 只能以自己持有的名（含接管来的）发送。用 list/query 看你持有哪些名。`, en: null })
export const statusPrimaryNotOwned = (name) => L({ zh: `primary "${name}" 不是你持有的别名——只能把主名设为自己持有的名。`, en: null })
// release：放弃自有别名。
export const sentReleased = ({ alias, newPrimary }) => L({ zh: `已释放别名 "${alias}"${newPrimary ? `；你的主名现为 "${newPrimary}"` : ''}。它现可被他人认领/讨回。`, en: null })
export const releaseNotOwned = (alias) => L({ zh: `无法释放 "${alias}"：你当前并不持有该别名。`, en: null })

// —— list：一站式态势概览（同伴 + 活动锁 + 我的房间）。空态 / 注册表失效降级 / 三区块装配 ——
export const noPeers = () => L({ zh: '当前没有同伴在线。', en: null })
export const registryStale = () => L({ zh: '（在线同伴探测机制可能已失效：注册表里有会话文件但均无法识别（Claude Code 升级更改了格式？）。同伴消息的收发不受影响；若持续，请更新 intercom 插件。）', en: null })
// 三区块行格式 = 具名双语 helper；区块名各一具名 helper；装配在 listBlock（### 子标题 + 行，条件略空块）。
const listPeerRow = ({ alias, text, label }) => L({
  zh: `- **${alias}** — ${text ?? '（无任务简述）'}${label ? ` _(${label})_` : ''}`,
  en: null,
})
// 我的房间行（list 的房间区块；全是「我在内」故不标 [我在内]，但保留「已关闭」标记）。
const myRoomRow = ({ rid, description, count, online, closed }) => L({
  zh: `- **#${rid}**${closed ? '（已关闭）' : ''} — ${description || '（无描述）'} · 成员 ${online}/${count} 在线`,
  en: null,
})
// 待处理消息摘要行（list 的待处理区块）：未读私信/房间计数 + 其中期待回应数。最近 N 条由 recentLines 续在其后（具名 queryLine 渲染、带 #短号）。
const pendingSummaryLine = ({ inboxCount, roomCount, expectsReplyCount }) => L({
  zh: `未读私信 ${inboxCount} · 未读房间 ${roomCount}${expectsReplyCount ? `（其中 ${expectsReplyCount} 条期待回应）` : ''}`,
  en: null,
})
const listSectionHeads = () => ({
  peers: L({ zh: '在线同伴', en: null }),
  pending: L({ zh: '待处理消息', en: null }),
  locks: L({ zh: '活动资源锁', en: null }),
  rooms: L({ zh: '我的房间', en: null }),
})
// listBlock：`## 态势概览 · 时间` 顶层标题 + 四区块（同伴必有；待处理/活动锁/我的房间为空则整块略）。每块 = `### 区块名` + 行（具名 helper 预渲染 join）。
// peersEmpty 由 handler 供（无同伴时的文案，handler 据 registryLooksStale 选 noPeers/registryStale），故 list 永远至少有同伴区块。
// pending（只读、不动游标）：handler 经 collectUnreadSummary 算未读计数 + 最近 3 条（queryLine 预渲染、带 #短号便于和自动投递对账判重复）。
export const listBlock = ({ now, peers, peersEmpty, lockRows, roomRows, pending }) => {
  const head = listSectionHeads()
  const section = (title, body) => `${mdSubHeading(title)}\n${body}`
  const peersBody = (peers && peers.length) ? peers.map(listPeerRow).join('\n') : peersEmpty
  const blocks = [section(head.peers, peersBody)]
  if (pending && (pending.inboxCount || pending.roomCount)) {
    // 摘要行（prose，无 bullet）+ 最近 N 条（queryLine 预渲染，加 `- ` 列表前缀）。
    blocks.push(section(head.pending, [pendingSummaryLine(pending), ...pending.recentLines.map((l) => `- ${l}`)].join('\n')))
  }
  if (lockRows && lockRows.length) blocks.push(section(head.locks, lockRows.map(lockListRow).join('\n')))
  if (roomRows && roomRows.length) blocks.push(section(head.rooms, roomRows.map(myRoomRow).join('\n')))
  return `${mdHeading(L({ zh: '态势概览', en: null }), now)}\n\n${blocks.join('\n\n')}`
}

// —— status：过长 / 成功 ——
export const statusTooLong = ({ len, max }) => L({ zh: `状态过长（${len}>${max} 字符）；请精简为一行任务简述，或调高 STATUS_MAX_CHARS。`, en: null })
export const statusUpdated = (from) => L({ zh: `已更新 ${from} 的任务简述。`, en: null })

// —— query 空态（noMessages，query 复用）——
export const noMessages = () => L({ zh: '没有消息。', en: null })

// —— query：历史查询（与 deliverLine 是变体，别并：真实 to、无 mark；待回应由 unanswered 过滤在集合层表达，不逐行标）——
export const descQuery = () => ({
  summary: L({ zh: '查询消息历史（不影响同伴消息的自动投递）。', en: null }),
  params: {
    channel: L({ zh: '渠道（必填，二选一，不混）："broadcast" 看广播 / "inbox" 看私人信箱。', en: null }),
    as: L({ zh: '视角身份（同伴别名或会话 sid，可加 @ 前缀）；留空=自己。inbox 渠道决定看谁的信箱；unanswered 以该身份为"应回复者"基准。未知身份报错。', en: null }),
    sender: L({ zh: '可选：只看该身份（同伴别名或会话 sid，可加 @ 前缀）发的消息。未知身份报错。', en: null }),
    unanswered: L({ zh: 'boolean. 可选：只看求回应（expects_reply）且 as 尚未回复的（近期历史的 triage 辅助；受 GC 影响、非持久账本）。', en: null }),
    contains: L({ zh: '可选：正文子串过滤（大小写不敏感）。', en: null }),
    since: L({ zh: '可选：只看该时间起（含）及之后的消息。标准时间（ISO 8601）：裸日期 "2026-06-25" 按本地当天 00:00:00 算，带时间/时区的串（"2026-06-25T14:30:00+08:00"）按其自身语义。可与游标/sender/contains 叠加。', en: null }),
    until: L({ zh: '可选：只看该时间（含）及之前的消息。标准时间（ISO 8601）：裸日期 "2026-06-25" 按本地当天 23:59:59 算。与 since 同给即区间查询（含两端整日）。', en: null }),
    before: L({ zh: '游标：返回早于该 #编号的更旧一页（与 after 互斥）。', en: null }),
    after: L({ zh: '游标：返回晚于该 #编号的更新一页（与 before 互斥）。', en: null }),
    offset: L({ zh: '偏移：从最近端跳过 N 条再取（与游标互斥；同给时游标优先）。', en: null }),
    limit: L({ zh: '页大小（默认 20，上限 100）。', en: null }),
  },
})
// queryLine：真实 to、无 mark；与 deliverLine（"你"+mark）**别并**。
export const queryLine = ({ ref, from, to, label, replyRef, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}] ${body}`,
  en: null,
})
// queryBlock：`## 消息历史 · 时间` 标题 + 每条一行（queryLine 预渲染，装配层加 `- ` 列表前缀，queryLine 契约骨架不变）+ 可选页脚。
export const queryBlock = ({ now, lines, footer }) => `${mdHeading(L({ zh: '消息历史', en: null }), now)}\n${lines.map((l) => `- ${l}`).join('\n')}${footer ? `\n${footer}` : ''}`
// 分页页脚：按方向给下一页锚点提示。
export const queryPageFooter = ({ dir, channel, ref }) => L({
  zh: dir === 'after' ? `更新 → query(channel="${channel}", after="${ref}")` : `更早 → query(channel="${channel}", before="${ref}")`,
  en: null,
})
// query 错误（独立 prose，非变体）
export const queryCursorConflict = () => L({ zh: 'before 与 after 不能同时给：二选一（都不给则取最近一页）。', en: null })
export const queryRefNotFound = (ref) => L({ zh: `游标 #${ref} 在当前渠道找不到（可能已被回收）：不带游标重查即可看最近一页。`, en: null })
export const queryRefAmbiguous = (ref) => L({ zh: `游标 #${ref} 有多条匹配（短编号碰撞）：请改用更完整编号或不带游标重查。`, en: null })
// 时间过滤错误：非法时间串 / 区间下界晚于上界。
export const queryTimeInvalid = (field, value) => L({ zh: `时间参数 ${field}="${value}" 无法解析：请用标准时间（ISO 8601），如 "2026-06-25" 或 "2026-06-25T14:30:00+08:00"。`, en: null })
export const queryTimeRange = (since, until) => L({ zh: `since（${since}）晚于 until（${until}）：时间区间下界不能晚于上界。`, en: null })

// —— lock acquire/release：文案 + 错误 + action 错误 ——
// 锁目标参数渲染：op 锁 → op="..."；path 锁 → path="..."（ns 缺省视作 path，兼容旧记录）。
const lockTargetArg = ({ ns, resource }) => (ns === 'op' ? `op="${resource}"` : `path="${resource}"`)
export const lockHeld = ({ resource, ns, from, reentrant }) => L({ zh: `✅ 你现在持有 ${resource}${reentrant ? '（重入，已持有）' : ''}。完成该区段编辑后请尽快释放：lock(action="release", ${lockTargetArg({ ns, resource })})。`, en: null })
// 锁交接到我（notify=one handoff）：被交接者已持有，直接进，**绝不重抢**（与 lockFreeNextStep/lockProgressInjection 的"去重抢"是反语义，独立勿并）。
export const lockHandedToYou = ({ resource, ns }) => L({ zh: `🤝 锁已交接给你：你现在持有 ${ns === 'op' ? 'op:' : ''}${resource}——可直接进入该区段，无需再 acquire。完成后请尽快释放：lock(action="release", ${lockTargetArg({ ns, resource })})。`, en: null })
export const lockNotHeld = ({ resource, holder, state }) => L({ zh: `❌ 你未持有 ${resource}；当前持有者 ${holder}（${state}）。`, en: null })
export const lockRetryHint = () => L({ zh: ' 可稍后重试，或改用不冲突的区段 / 广播协调。', en: null }) // 接 lockNotHeld 之后（不 wait 时）
// lock(wait) 同步等待超时 / 被惊群抢先 → ❌「可重试」（§8.2，决策 4：失败重试覆盖 CC 超时）。
export const lockWaitTimedOut = ({ resource, ns, holder }) => L({ zh: `❌ 等待 ${ns === 'op' ? 'op:' : ''}${resource} 超时或被抢先${holder ? `（当前持有者 ${holder}）` : ''}，你**仍未持有**——可重发 lock(action="acquire", ${lockTargetArg({ ns, resource })}, wait=true) 继续等，或改用不冲突的区段 / 广播协调。`, en: null })
export const lockReleased = (resource) => L({ zh: `✅ 已释放 ${resource}。`, en: null })
// notify=one 交接成功（释放方视角）：锁已原子转给某订阅者，ta 会被唤醒接手（与 lockReleased 区分：锁未空、已易主）。
export const lockHandedTo = ({ resource, ns, to }) => L({ zh: `🤝 已把 ${ns === 'op' ? 'op:' : ''}${resource} 交接给 ${to}；ta 会被唤醒、醒来即持有，无需重抢。`, en: null })
export const lockNotFound = (resource) => L({ zh: `${resource} 当前无人持有，无需释放。`, en: null })
export const lockNotYours = ({ resource, holder, from }) => L({ zh: `未释放：${resource} 由 ${holder} 持有，非你（${from}）所持。`, en: null })
export const unknownLockAction = (action) => L({ zh: `未知 action="${action ?? ''}"：用 "acquire" / "release" / "subscribe" / "unsubscribe"（查看活动锁用只读 list）。`, en: null })
export const illegalResource = (msg) => L({ zh: `非法锁目标：${msg}`, en: null }) // lock acquire/release 共用（真去重）

// —— lock subscribe/unsubscribe（订阅登记 + 取消）——
export const lockSubscribed = ({ resource, ns }) => L({ zh: `✅ 已订阅 ${ns === 'op' ? 'op:' : ''}${resource}；持有者释放（或把锁交接给你）时会唤醒你。`, en: null })
export const lockUnsubscribed = ({ resource, ns }) => L({ zh: `已取消订阅 ${ns === 'op' ? 'op:' : ''}${resource}。`, en: null })
// —— 异步订阅者(async:true,idle)经 channel wake:true 推送的唤醒通知正文(§10)。async:false 阻塞等待者由 WatchPort 自醒、不收这些。——
// 交接给异步订阅者时:它醒来已持有该锁。
export const lockHandoffWakeBody = ({ resource, ns, from }) => L({ zh: `🤝 ${from} 把锁 ${ns === 'op' ? 'op:' : ''}${resource} 交接给你——你现在已持有它（无需重抢），用完请 release。`, en: null })
// release(notify=all) 释放时:通知曾订阅的异步订阅者可重抢。
export const lockReleaseWakeBody = ({ resource, ns, from }) => L({ zh: `🔓 ${from} 释放了锁 ${ns === 'op' ? 'op:' : ''}${resource}——你之前订阅的，现在可重新 acquire。`, en: null })
// lock(wait) 被 CC 取消(超时/用户中断)时的优雅收尾文案。订阅已在 finally 拆除(零孤儿)。
export const lockWaitAborted = ({ resource, ns }) => L({ zh: `⏹️ 等待 ${ns === 'op' ? 'op:' : ''}${resource} 已被取消（超时或中断）；订阅已清。可重发 lock(wait) 继续等；若需长期等待，考虑在后台任务里运行并用 TaskOutput 轮询。`, en: null })

// —— 活动锁行格式（lockListRow）：由 list 的「活动资源锁」区块复用装配（lock_list 工具已并入 list）。
//    行 = `- ` + `[op:]资源`（反引号包，markdown 行内代码）` ← 持有者（存活态[；备注]）[　订阅者：…]`；存活态 ONLINE/DEAD 是协调依赖，勿丢。
const lockListRow = ({ resource, ns, holder, state, note, subscribers }) => L({
  zh: `- \`${ns === 'op' ? 'op:' : ''}${resource}\` ← ${holder}（${state}${note ? `；${note}` : ''}）${subscribers && subscribers.length ? `　订阅者：${subscribers.join('、')}` : ''}`,
  en: null,
})

// ════════ 房间模型（B1，§5）：4 工具描述 + 结果 + presence 背景消息 ════════
export const descListRooms = () => ({
  summary: L({ zh: '列聊天室目录（名 + 描述 + 成员 在线/总 + 我是否在内），按 as 视角过滤、按 id/描述搜索；可选 members 档展开成员名册（含在线/离线 + 加入时间，在线优先）。查看自己加入的房间也可用 list。', en: null }),
  params: {
    as: L({ zh: '视角身份（看谁加入的房间，同伴别名或会话 sid，可加 @ 前缀）：留空=自己 / "<别名或 sid>"=该同伴加入的房间 / "__project__"=全部房间（全局哨兵，与 broadcast 同义的项目级视角）。未知身份报错。给 room 时忽略。', en: null }),
    search: L({ zh: '可选：子串过滤（大小写不敏感），匹配房间 id 或描述。可与 as 叠加。给 room 时忽略。', en: null }),
    room: L({ zh: '可选：只看某一房间的全员名册（单房视角，等价旧 query_room）；给定时忽略 as/search，members 默认视作 "all"。', en: null }),
    members: L({ zh: '可选成员展开档："none"（默认，只显示 在线/总 计数）/ "online"（展开但只列在线成员）/ "all"（展开全员含离线，每成员标在线/离线 + 加入时间）。无 room/search 收窄且目录房间过多时，按成本闸只给计数、不逐房展开。', en: null }),
  },
})
export const descManageRoom = () => ({
  summary: L({ zh: '房间写一站式：不存在→创建（你自动加入）；已存在→改 description / 关闭·重开（closed）/ 增删成员（add/remove）。关闭=仅禁新发（成员/历史/查询/重开均不受影响、可逆）。房间名=不可变唯一 id。', en: null }),
  params: {
    room: L({ zh: '房间名（rid，不可变唯一 id；/^[a-z0-9][a-z0-9_-]*$/）。不存在则创建，已存在则按下列字段更新。', en: null }),
    description: L({ zh: '房间用途/话题描述（建房须设、可后续更新）；list_rooms 展示之。', en: null }),
    closed: L({ zh: 'boolean. true=关闭（此后拒绝任何新 send，历史/成员保留、仍可 query/leave，可重开）；false=重开。项目室不可关闭。', en: null }),
    add: L({ zh: '要加入的成员数组（每项=同伴别名或会话 sid，可加 @ 前缀；join 自己 / invite 他人）。', en: null }),
    remove: L({ zh: '要移出的成员数组（每项=同伴别名或会话 sid，可加 @ 前缀；leave 自己 / kick 他人）。', en: null }),
  },
})
// presence 背景消息正文（wake:false，进房间历史；from=操作者展示名由 send 路径标在行首）。
export const roomJoinedPresence = (who) => L({ zh: `${who} 加入房间`, en: null })
export const roomLeftPresence = (who) => L({ zh: `${who} 退出房间`, en: null })
// 项目室（B2，§5）：固定描述 + 自动 join presence（每会话一次）。
export const projectRoomDescription = () => L({ zh: '项目级，全员自动加入（广播）', en: null })
export const projectRoomJoinedPresence = (who) => L({ zh: `${who} 加入项目室`, en: null })
// 项目室不可关闭守卫（manage_room closed:true on __project__，§5/§95）。
export const projectRoomNotCloseable = () => L({ zh: '项目室不可关闭（全员自动加入的项目级广播房间）。', en: null })
// 建房须带描述守卫（manage_room 创建新房间时 description 缺/空 → 抛；既使「描述必填」成真，也堵死「成员-only 调用 typo 自动建空房」）。
export const roomNeedsDescription = (rid) => L({ zh: `建房须带描述：创建新房间 #${rid} 必须给 description（房间用途/话题）。若想操作已有房间，请确认房名无误。`, en: null })
// manage_room 合并结果：一句话汇总本次房间写的全部增量（建房 / 关闭·重开 / 改描述 / 成员增删 / 已在房中）。
//   - 建房：「✅ 已创建房间 #rid，你已自动加入」+ 可选增量后缀。
//   - 非建房：把发生的变更子句拼成一句；无任何变更 → 「无变更」。
//   - open/close 语义：closed:true→关闭（仅禁新发、可逆），closed:false→重开；成员/历史/查询不受影响。
//   - alreadyMembers：add 的目标已在房中（非真新增）→ 与「加入 X」区分呈现（④.3）。
export const roomManaged = ({ rid, created, closed, descriptionSet, added, removed, alreadyMembers }) => {
  const clauses = []
  if (closed === true) clauses.push('已关闭（仅禁新发，可重开）')
  if (closed === false) clauses.push('已重开')
  if (descriptionSet) clauses.push('已更新描述')
  if (added && added.length) clauses.push(`加入 ${added.join('、')}`)
  if (removed && removed.length) clauses.push(`移出 ${removed.join('、')}`)
  if (alreadyMembers && alreadyMembers.length) clauses.push(`${alreadyMembers.join('、')} 已在房中`)
  if (created) return L({ zh: `✅ 已创建房间 #${rid}，你已自动加入${clauses.length ? `；${clauses.join('；')}` : ''}。`, en: null })
  return L({ zh: clauses.length ? `已更新 #${rid}：${clauses.join('；')}。` : `#${rid} 无变更。`, en: null })
}
export const roomNameTaken = ({ rid }) => L({ zh: `房间 #${rid} 已存在（房间名是不可变唯一 id）。`, en: null }) // 仅作守卫文案；manage_room 幂等更新不报此
// 房间写/读错误（query 房间渠道 / list_rooms 单房视角 的房间不存在守卫复用 roomNotFound；成员解析失败用 roomMemberOffline）
export const roomNotFound = (rid) => L({ zh: `房间 #${rid} 不存在；先用 manage_room 创建。`, en: null })
export const roomSendClosed = (rid) => L({ zh: `房间 #${rid} 已关闭（closed），拒绝新消息；可 query 补读历史或重开（manage_room closed=false）。`, en: null })
export const roomMemberOffline = (alias) => L({ zh: `"${alias}" 不在线或不存在，无法加入房间；先用 list 查看。`, en: null })
// list_rooms 空态 / 装配
export const noRooms = () => L({ zh: '当前没有聊天室。', en: null })
// 过滤后无匹配（as 视角/search 命中空集，与"一个房间都没有"区分，便于判断是过滤太窄还是真没房间）。
export const noRoomsMatch = () => L({ zh: '没有匹配的聊天室（可调整 as 视角或 search 重试）。', en: null })
const roomsRow = ({ rid, description, count, online, mine, closed }) => L({
  zh: `- **#${rid}**${closed ? '（已关闭）' : ''} — ${description || '（无描述）'} · 成员 ${online}/${count} 在线${mine ? ' [我在内]' : ''}`,
  en: null,
})
// 成员行（单房名册平铺 / 目录展开缩进共用）：alias + 存活态 + 加入时间（join_ts=0→「—」未知）。indent=目录展开缩进。
const roomMemberLine = ({ alias, alive, join_ts }, indent = '') => L({
  zh: `${indent}- ${alias}（${alive ? '在线' : '离线'}）· 加入 ${join_ts > 0 ? nowStamp(join_ts) : '—'}`,
  en: null,
})
// 成员展开被成本闸截断时的尾注（list_rooms members!='none' 但目录房间过多、未逐房展开）。
export const roomsExpandTruncated = () => L({ zh: '（房间较多，未逐房展开成员；传 room=<房名> 或 search 收窄以查看成员名册）', en: null })
// roomsBlock：`## 聊天室 · 时间` 标题 + 每房一行；行可带 .members（[{alias,alive,join_ts}]）→ 缩进展开成员子列表。footer 可选（成本闸尾注）。
export const roomsBlock = ({ now, rows, footer = '' }) => {
  const body = rows.map((r) => {
    const head = roomsRow(r)
    if (!r.members) return head
    if (r.members.length === 0) return `${head}\n  - （无成员）`
    return `${head}\n${r.members.map((m) => roomMemberLine(m, '  ')).join('\n')}`
  }).join('\n')
  return `${mdHeading(L({ zh: '聊天室', en: null }), now)}\n${body}${footer ? `\n${footer}` : ''}`
}
// 单房名册空态。
export const noRoomMembers = (rid) => L({ zh: `房间 #${rid} 当前没有成员。`, en: null })
// 单房 members:"online" 但成员全离线（有成员、无在线者）——与「真空房」区分。
export const noOnlineRoomMembers = (rid) => L({ zh: `房间 #${rid} 当前没有在线成员（成员均离线；用 members:"all" 看全员）。`, en: null })
// roomMembersBlock：`## #<rid> 成员 · 时间` 标题 + 每成员一行（平铺）。members = [{ alias, alive, join_ts }]（在线优先排序由 handler 做）。
export const roomMembersBlock = ({ now, rid, members }) => `${mdHeading(L({ zh: `#${rid} 成员`, en: null }), now)}\n${members.map((m) => roomMemberLine(m)).join('\n')}`


// ════════ deliver / formatMessages（deliver.mjs：投递批推入会话上下文） ════════
// 自律提醒（投递批尾）——与 persona 的 PERSONA_REPLY_NOTE 是**两版语境变体**（scarlet-heron：非纯漂移，别并成一句）。
export const deliveryReminder = () => L({ zh: '（仅在你判断来自同伴的消息确实需要行动/回应时才处理/回复同伴；否则继续手头的工作，不要无意义回信）', en: null })
export const expectsReplyMark = () => L({ zh: ' ⏳期待回应（无相关内容可不回复）', en: null }) // 给收件方每条带 expects_reply 的消息加；中性措辞
export const selfRecipientLabel = () => L({ zh: '你', en: null }) // deliver 行内 m.to===本会话 的收件方显示名（广播仍用 broadcastLabel）
// **行格式是 query(queryLine) 的变体**：收件方用"你"、且带 expects_reply 尾标——别并（query 用真实 to、无 mark）。
export const deliverLine = ({ ref, from, to, label, replyRef, mark, body }) => L({
  zh: `[#${ref} ${from}→${to}${label ? ` · ${label}` : ''}${replyRef ? ` ↩#${replyRef}` : ''}${mark}] ${body}`,
  en: null,
})
export const deliveryBatchHead = (now) => L({ zh: `📨 来自同伴的新消息（当前 ${nowStamp(now)}）：`, en: null })
// deliverBatch：head + 每条一行（行由 deliverLine 预渲染）+ reminder 尾。模板多行布局，行 join 在装配函数。
const DELIVER_BATCH_TPL = compilePair({
  zh: `<%= it.head %>
<%= it.body %>
<%= it.reminder %>`,
  en: null,
})
export const deliverBatch = ({ head, lines, reminder }) => renderBlock(DELIVER_BATCH_TPL, { head, body: lines.join('\n'), reminder })

// ════════ on-session-start persona 注入（on-session-start.mjs：会话开场身份/工具清单） ════════
// 自律提醒（persona）——与 deliver 的 DELIVERY_REMINDER 是两版语境变体（非纯漂移、别并）。
export const personaReplyNote = () => L({ zh: '注意：仅在你判断来自同伴的消息确实需要行动/回应时才处理/回复同伴；否则继续手头的工作，不要无意义回信。', en: null })
// personaBlock：纯拼接装配（无循环 → JS 模板字面，不上 Eta）。内联 6 句正文(intro/list/send/status/lock/query)，
// 引用 replyNote(护栏②)/anchor/idleArm(护栏④)。装配顺序：intro→工具清单5句→replyNote→anchor→(可选)idleArm。
export const personaBlock = ({ alias, replyNote, anchor, idleArm }) => L({
  zh: `你是同伴 **${alias}**（同项目跨会话消息）。可用 MCP 工具：
\`list\` 一站式概览：在线同伴及其当前任务 + 当前活动资源锁 + 我加入的房间；
\`send\` 发送消息（\`to\` 填 "broadcast" 或某同伴别名）；
\`status\` 更新你正在做什么——任务转向、完成、交接或下线时请诚实改它，别给同伴留过时的"进行中"；
\`lock\` 认领/释放区段锁（活动锁的查看并入 \`list\`），开工前避免与同伴改同一文件；
\`query\` 查广播/私信历史（按渠道，可分页/过滤；一般无需主动用）。收到的同伴消息会在你工作过程中自动注入。
${replyNote}${anchor}${idleArm ? `\n\n${idleArm}` : ''}`,
  en: null,
})
export const personaStartAnchor = (now) => L({ zh: `（会话启动时间 ${nowStamp(now)}；list/query 与收到的消息均标注绝对时间（含秒、含全年份），并附"当前时间"锚点，可据此判断新旧。）`, en: null })

// ════════ 工具别名懒解析报错（chat 的 send/status/query/lock 用） ════════
export const channelAliasNotReady = () => L({ zh: '本会话别名尚未就绪，请稍后重试。', en: null }) // chat 的 send/status/query/lock 别名懒解析超预算时抛
