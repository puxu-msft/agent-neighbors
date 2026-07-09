# Channel 自检探针（channel self-probe）设计

> 状态：**已实现（代码 + 645 确定性测试全绿）；真机 render 验收（AC1-3/B1）待交互核验**（见 [ACCEPTANCE §8](../ACCEPTANCE.md)、§10）。本文是 spec = **做什么 & 为什么**（问题、意图、语义、验收）；实现 how 见配套 plan [`../plans/2026-07-09-channel-self-probe.md`](../plans/2026-07-09-channel-self-probe.md)。AC1-3 真机核验通过后按 §11 归档。
> 关联：ARCHITECTURE [§8 channel 推送泵](../ARCHITECTURE.md)（含 §10.1 存活天花板）、记忆 `channels-always-available-patched`、前人调查 [`capability-investigation.md`](../../../exp/channel-dedup-poc/capability-investigation.md)。

## 1. 背景与问题

intercom 的旗舰能力是 **channel 实时推送**：同伴的 `wake:true` 消息经 `notifications/claude/channel` 实时 PUSH 进一个**空闲**会话的上下文，把它唤醒。但这条通道被一个门控卡着——**只有 CC 以 `--dangerously-load-development-channels plugin:intercom@xps-marketplace`（或等效补丁）启动时推送才生效；否则服务器照连、通知照写进 stdout、但 CC 收到后静默丢弃**（[channel-server.impl.mjs `pushOne` 注释](../../mcp/channel-server.impl.mjs)）。

三个已确证的事实叠加，使"本会话到底能不能被实时唤醒"对会话自身**不可知**：

1. **server 端永远不知道 CC 会不会渲染推送。** SDK 的 `assertNotificationCapability` 对 `notifications/claude/channel` **没有任何 case**——通知无论 client 有没有该能力都照写、fire-and-forget，写进 stdout 即 resolve、不 reject。
2. **握手确定性检测这条捷径已被验证死路。** 前人调查 `capability-investigation.md` 结论：`getClientCapabilities()` 读得到 `experimental['claude/channel']`，但它声明的是"CC 支持 channel 协议这一特性"、**大概率非 server-allowlist-aware**——标志开但本插件不在 allowlist 时仍**假阳性**，语义不足，不能作为"本 server 的推送会落地"的判据。
3. **接收侧无任何 hook / 文件写点** 会在模型真正消费 `<channel>` 事件时触发——**唯一能确认"这次真收到了"的实体就是模型自己**。

而且"channel 恒可用"这个老前提**已经破了**：记忆 `channels-always-available-patched` 实证 **CC 自动更新会悄悄抹掉 channel 补丁**（2026-06-25，2.1.181 无 flag → channel wake 失效）。所以这不是理论问题——一次静默的 CC 自更就能让一个会话以为自己能被唤醒、实则收不到,而它**毫无察觉**。

`channelHealthy`（server→client `ping`）**答不了这个问题**：ping 是协议层请求，CC 无论有没有标志都会应答，它只证"传输层可达/可排空"、**不证"channel 会被渲染"**（ARCHITECTURE §8 已明述此天花板）。

## 2. 目标与意图

让**运行中的会话静默自知**："本会话的 channel 实时接收是否就绪。" 结论**只给模型自己用**（调整自我认知与协作行为，如是否可以依赖被同伴实时唤醒），**不面向用户、不落库、不广播给同伴**。

## 3. 精确语义（本设计的核心约束）

自检产物是**一条纯正向、窄口径的能力确认消息**，经 channel 送达当前会话：

- **收到该消息** ⟺ 一条**具体正向事实**成立：本会话的 channel 实时推送在线，同伴的 `wake:true` 消息能在本会话空闲时实时送达。收到即自证（因为它只可能经 channel 到达）。
- **没收到该消息** ⟹ **不推出任何结论**。**绝不**据此认为"发不出消息给同伴 / 收不到同伴消息"——发送走 Redis、活动时的钩子投递都**不依赖 channel**，没有这条自检照样能收发。channel 只是"空闲实时唤醒"这一条**增益通道**，非收发的必要条件。

关键机制保证：**因为本设计不做任何 SessionStart 上下文注入**，收不到自检的会话根本不会读到任何相关文字 → **天然不会做负向推断**。收到自检的会话，则由消息内容本身把口径限定成正向确认。语义正确性因此不依赖模型的克制,而由"无注入"的结构保证。

## 4. 非目标

- **不是收发能力检测。** 不判断"能否 send 给同伴 / 能否经钩子收到同伴消息"（那两条不依赖 channel、且本就有各自的错误回执）。仅判"channel 实时接收就绪"。
- **不面向用户。** 模型静默自知,不向用户汇报此自检(除非用户主动问)。
- **无负例信号。** 不产生"你是钩子-only / 你收不到"之类的负向消息或注入。
- **无 context 注入。** 不改 persona/SessionStart 的 `additionalContext` 文本来承载规则(与"无负例"互为表里)。
- **不改投递正确性路径。** 不在 `pump()`/游标/self-skip/claim 上开任何口子。

## 5. 设计

### 5.1 触发方：arm-read + SessionStart hook 经 Redis 标记（组合，对 `/clear` 生命周期不敏感）

SessionStart hook 是**独立短命进程**，自己没有 server→CC 的 stdout 管道——**只有常驻的 MCP server 进程能真正 push channel 事件**。故触发路径为：**hook 在 Redis 里落一个耐久的"自探请求"标记 → 常驻 server 感知后朝自己的 client 发那条 `<channel>`**。

**为何要 hook 标记、而不只在 server 武装泵时自发一次?** `armChannelPump` 一个 server 寿命内**只跑一次**（[intercom-server.impl.mjs:604](../../mcp/intercom-server.impl.mjs)，`connect` 后 fire-and-forget 一次；`exitOnDisconnect` 使 client 断开即进程退出）。诉求是让模型在 **`/clear`（上下文被清、自检事件也没了）** 后仍能重新自知能力。**这里有一个必须实测才能定的生命周期事实（B1，见 §11）：`/clear` 到底是"同进程保留 stdio、只清模型上下文"，还是"重启会话 = 新进程 = server 重连重新 arm"?** 两种答案下本设计都正确,只是各由不同路径覆盖 `/clear`:

- 若 `/clear` **重启进程**（新 server 重新 arm）→ **arm-read** 路径自己会重探;hook 标记与它经**去重**（§5.3）共存、不重复。
- 若 `/clear` **保留同进程**（不重 arm）→ 只有 **hook 标记 + server 侧感知** 能补发,arm-read 覆盖不到。

故设计取**二者组合 + 去重**：arm-read 覆盖 startup（无竞态）与"重启式" `/clear`/resume;hook 标记覆盖"同进程式" `/clear`;去重防两路在同一次 startup 双发。**不把正确性押在 B1 的答案上**——实测结果只决定 hook 标记是"载重路径"还是"冗余但无害的双保险",不改变设计骨架。resume 几乎肯定是新进程（`--resume` spawn 期重注同 sid），由 arm-read 覆盖。

### 5.2 动作：server 朝自己的 client 发一条 `<channel>` 自检事件

server 感知到自探请求后，用一条**独立的诊断推送**（形同 `pushOne`，即 `server.server.notification({ method:'notifications/claude/channel', ... })`）朝自己的 client 发一条带**独特标记**的自检事件。内容 = §3 定义的纯正向确认，无任何负向或"否则如何"的措辞。

**这条推送不经 `send`/Redis 消息流/pump/self-skip/claim，且从不落任何 store**——它是纯 server→client stdout 写，不写消息流、不建游标、不占未读计数,故既不动 §4 的正确性路径,也**绝不污染 `query`/`list` 的未读**。实现需自行合成一个供 `formatMessages` 用的临时 `m`（`meta.from`/`meta.id` 取诊断占位值,plan 定），该 `m` 仅用于渲染、绝不 `post`。

**server 端 SDK 无条件写出通知（§1 事实 1）**：`notifications/claude/channel` 无 `assertNotificationCapability` case，故 server 端"发了"与否**不代表** CC 会渲染——落地与否只有模型（上下文）能观测。这决定了验收 oracle 的位置（§8）。

### 5.3 信道：独立 probe 标记 + 扩展订阅 + 轮询兜底 + 进程内去重（否决 self-skip 豁免）

> plan 决定（已实现）：探针取 poll-only（arm-read + 2s 轮询），不为它扩展 subscribeKeyspace——keyspace 仅延迟优化、轮询保正确性；消解复审 M2/M3。

hook 与 server 跨进程,用一个**独立、耐久的 probe 标记键**（如 `intercom:{ns}:selfprobe:<sid>`，具体 schema 留给 plan）通信,**而非 Redis fire-and-forget pub/sub**——耐久标记消除"hook 先 publish、server 后订阅"的丢失竞态。server 侧感知的正确性由**轮询兜底**保证、keyspace 通知只作低延迟优化（与 pump 同范式）：

- **武装期(startup)**：server 在 `armChannelPump` 时读一次该标记 → 有新请求即发自检（arm-read 是直接 GET,不依赖 keyspace,覆盖 startup 无竞态）。
- **扩展订阅(非"复用现成")**：现有 `subscribeKeyspace` 只订 `msg:inbox:<sid>:new:z` 与 `room:*:z`、且单一 `onEvent` 回调恒走 `debouncedPump`——**probe 标记键不在其中**。故 plan 须**扩展订阅集**纳入 probe 键,并把 probe 键事件**路由到独立的"发自检"回调（非 `pump`）**（改 `subscribeKeyspace` 为按键路由,或起一个平行的专用订阅）。
- **轮询兜底(correctness,非可选)**：keyspace 是 best-effort（托管 Redis 可能禁 `CONFIG SET notify-keyspace-events`,pump 正因此有 2s 轮询 + arm 首拍）。probe 必须有**对应的周期重读**（搭 pump 现有 2s interval 或 beat loop 顺带重读标记 + 去重）——否则 keyspace 关时"同进程 `/clear` 重探"（AC3）静默失效。keyspace 通知只是把延迟从"下一拍轮询"降到"即时"。
- **订阅先于快照**：为堵 arm-read 与订阅之间的 TOCTOU 间隙,先订阅再读标记（watch-then-snapshot);轮询兜底也天然吸收此间隙。
- **进程内去重(非分布式 CAS)**：arm-read 与 keyspace/轮询回调**都在同一个 server 进程**（一会话一进程,记忆 `subagent-shares-session-mcp-server`）→ 去重是**进程内 `lastProcessed` 时刻比较**即可,标记未更新则不重发,防 startup 期"arm-读 + hook-写"双发。**无需 Redis CAS**。
- **db/prefix 单一真源**：标记写入（hook 侧）与 keyspace 通道 `__keyspace@<db>__:` 必须同源——db 取 `keyspaceDb()`/`keyspaceChannelPrefix()`、前缀取 `redisPrefix()`（[conn.mjs](../../lib/storage/redis/conn.mjs)），否则重蹈 conn.mjs 专门修过的"db 不匹配 → keyspace 静默漏"坑。
- **后端假设**：本机制是 Redis-keyspace 特定的;插件为 Redis 单后端（`fs.watch` 已退役）,此假设成立、显式记之。

### 5.4 内容标记

自检事件带一个人类/模型都易辨的独特标记(如 `⟦intercom:channel-ready⟧`),使模型能明确辨认"这是 intercom 的 channel 自检、不是同伴消息"。确切文案留给 plan(需正向、窄口径、含'实时接收就绪'语义、不含负向措辞)。

## 6. 已考虑未采纳（record-not-adopted）

| 方案 | 为何不采纳 |
|---|---|
| **握手 `getClientCapabilities()` 确定性检测** | 前人调查已验证:非 server-allowlist-aware、语义不足、标志开但插件不在 allowlist 时假阳性。且它答的是"CC 支持 channel 特性",不是"本 server 推送会落地"。 |
| **在 `pump()` 里对 probe 标记豁免 self-skip、复用消息流投递** | 会在全插件最该保护的 at-most-once CAS 正确性核心上开口子(审计确认 `pump()` 纪律是最高价值资产);诊断功能不值得冒此风险。独立诊断推送与消息流零交互,更干净。 |
| **server 武装泵时一次性自发、不经 hook** | 免了跨进程 IPC,但 `armChannelPump` **一个 server 寿命只跑一次**——**若** `/clear` 是同进程保留 stdio（未证,B1/§11）,则上下文重置后无法重探。取组合设计（arm-read + hook 标记 + 去重）后,此路径其实作为 **arm-read** 被**保留**在设计里覆盖 startup/重启式重探;单靠它的不足仅在"同进程 `/clear`"一格,由 hook 标记补。故非"否决"而是"并入"。 |
| **fire-and-forget Redis pub/sub 作 probe 信道** | hook 先 publish、server 后订阅会丢请求(pub/sub 无持久);改用耐久标记键 + keyspace 通知消除竞态。 |
| **配对一条必达的 SessionStart 上下文注入做负例框架** | 上一轮设计残留;被"纯正向、absence 无推论"语义否决——无注入即天然无负向推断。 |

## 7. 验收标准

> **oracle 铁律**：server 端 SDK 无条件写出通知（§1 事实 1/§5.2）——"发了"不等于"落地"。故一切正/负例的判据 oracle 是**模型的上下文/transcript**（模型看到了什么）,**绝不是** server 的 stdout 或"通知调用返回"。正例 grep transcript 里的 `⟦intercom:channel-ready⟧`,给冷启动留有界等待窗。

- **AC1(正例真机,正控)**：CC 带 dev-channel 标志启动 → 模型 transcript 里出现一条带 `⟦intercom:channel-ready⟧` 的 `<channel>` 事件,内容为正向"实时接收就绪"。
- **AC2(负例真机,须与 AC1 配对方非空)**：CC **不带**标志启动 → transcript **不出现**该标记事件,且无任何负向注入/消息;send 与钩子投递照常。**单独看 AC2 会空洞**（"没出现"在机制完全没跑时也成立）——**必须与 AC1 同轮同装置作正控**：证明"带标志出现、不带标志不出现",差异归因于标志而非机制坏死。
- **AC3(`/clear` 重放,受 B1 与 keyspace 影响)**：带标志下触发一次 `/clear` → transcript **重新**出现该事件。**前提**：轮询兜底（§5.3）在位,故即使 keyspace 被托管 Redis 禁用也应成立;若 B1 实测为"重启式 `/clear`",此条由 arm-read 覆盖、若为"同进程 `/clear`"由 hook 标记 + 轮询覆盖。
- **AC4(去重)**：单次 startup 不产生重复自检事件（arm-read 与 hook-写经进程内 `lastProcessed` 去重,§5.3）。
- **AC5(零回归)**：不改 `pump()`/游标/self-skip/claim 行为;自检推送不落任何 store（`query`/`list` 未读计数不变）;既有 633 测试全绿;自检推送失败（reject/断连）best-effort 吞掉,绝不崩会话或钩子（遵 §9 钩子失败兜底契约）。

## 8. 测试策略

- **确定性单元/集成**：probe 标记写入 → server 感知（arm-read 与轮询两路各测）→ 触发一次 `pushOne`（用假 server/spy 断言 notification 被发一次、method/标记正确）；去重（同标记不重发、重复 arm 不重发）；轮询兜底（keyspace 关时轮询仍触发）；db/prefix 单源;标记**不写任何 store**（断言 `query`/`list` 未读不受影响）。**不 byte-pin 文案**（测行为/结构,遵 `intercom-test-discipline`）。
- **真机 billed E2E(AC1/AC2/AC3,必需)**：正/负例只有真 CC 能验,且**必须成对**（AC2 靠 AC1 作正控方非空,遵记忆 `revert-fix-to-prove-test-non-vacuous`/`pass-null-clean-not-self-validating`）。oracle = **transcript grep** `⟦intercom:channel-ready⟧`（非 server stdout）,带跨冷启动的有界等待。用 `e2e-coverage-and-oracles` skill 规范,避免 smoke 止步握手。真后端已预批准（记忆 `billed-real-backend-preapproved`）。

## 9. 风险与取舍

- **正向-only 且"正向信念不可撤销"（诚实边界）**：本设计能**确认**就绪、**无法在会话中途撤销**一个已收到的确认。故：
  - 对**从未收到**正向的会话——它只是停在保守默认（不主动依赖被唤醒）,§3 语义成立。
  - 对**已收到**正向、随后补丁被 CC 自更中途抹掉的会话——它会**保留一个已过时的"就绪"信念**、无信号翻转("sticky positive")。此窗口被"自更通常强制重启 → 新会话 → 掉探针 → 无正向"所收窄,但**不为零**。故 §3 的"保守默认"保证**仅适用于 never-received 情形**,不覆盖 mid-session 剥离。这是正向-only 设计的固有边界,如实记之、非缺陷。
- **冷启动延迟**：首次 `npm ci` 冷装可能使 server 武装晚于模型首轮活动 → 自检到达晚。因语义是"收到=正向、没收到=不推论",迟到最多让模型晚一点自知,不产生错误结论。可接受。
- **startup 期双触发**：arm-read 与 hook-写两路径经进程内去重防重复自检（AC4）。
- **标记键卫生（推荐 TTL 而非仅靠 GC）**：`gcDeadSessions` 现**只**清 inbox/房间水位/成员/续跑链/self（[gc.mjs](../../lib/gc.mjs)）,**不清**任意 `selfprobe:<sid>`。probe 标记应优先用 **Redis `EX` TTL** 自然过期（简单、健壮,不受 30 天且 registry 非空门控的 death-GC 影响）;若额外挂 death-GC 清理则须 plan 显式加该 sid 残留项。

## 10. 待实测确认（plan/impl 阶段的前置）

以下经验事实决定设计细节、须真机确认,不可凭代码推断（fact-check-before-respond）：

- **B1 — `/clear` 的进程语义**：`/clear` 是"同进程保留 stdio MCP server、仅清模型上下文",还是"重启会话 = 新进程 = server 重连重新 arm"?（实测法：真 CC 会话记 MCP server pid → `/clear` → 比对 pid 是否变。）结果只决定 hook 标记是载重还是双保险（§5.1 已使设计对两种答案都正确）,但须记录实测结论、据以标注 §5.1/§6。
- **keyspace 在目标 Redis 是否启用**：影响 `/clear` 重探延迟（启用=即时、禁用=下一拍轮询）;轮询兜底（§5.3）保证正确性、此项只关延迟。

> **2026-07-09 真机尝试结论（headless 未过，AC1-3/B1 仍待交互验）**：用 `claude 2.1.205 --plugin-dir <repo> --dangerously-load-development-channels server:chat -p …` headless 跑 AC1 **未触发探针**——redis 全库无本次运行的 `session:self:*`/`selfprobe:*`、transcript 无 persona 注入，即 **`-p` headless + `--plugin-dir` 未运行 intercom 的 SessionStart 钩子体**（harness 限制、非代码缺陷；代码由 645 确定性测试证实）。另两发现：① `--dangerously-load-development-channels` 在 2.1.205 已从 `--help` 隐藏但**仍被接受**（补丁 channel 仍可开、但非文档化 flag）；② 当前*启用*的 intercom 是旧缓存副本 `intercom@intercom-marketplace`（commit c74fb862、无本特性），须 `/plugin install/update` 拉活仓库新码。→ **AC1-3/B1 需一次交互式真机会话人工核验**（见 [ACCEPTANCE §8](../ACCEPTANCE.md)）；确定性层已完成。

## 11. 归属与 roadmap

本特性是对 ARCHITECTURE §8/§10.1 已述"channel 落地不可被动检测"天花板的**正向侧补强**:不追求被动确定性检测(已证不可行),而给运行中的会话一条主动的、自证式的正向能力确认。实现落地后:更新 ARCHITECTURE §8(新增"channel 自检探针"小节)、CHANGELOG(Added),并把本 spec 移入 `docs/archive/specs/` 加现状注解(遵插件归档纪律)。
