# Subagent 与 Intercom（边界 · 探索 · 方案）

> **决策(2026-06-15):subagent 不作为通信参与方,本插件不为其加支持。**
> 本文记录该决策的依据:为什么 subagent 当不了同伴(探索发现 §1–2)、若将来要支持有哪些可行方案及取舍(§3),以及现状下的实用建议(§4)。结论以本文为准;与早期对话/归档冲突时以本文 + `ARCHITECTURE.md` 为准。

"subagent" 指经 Agent/Task 工具从某会话内派生的子代理;"同伴/会话"指独立的交互式 Claude Code 会话(intercom 的一等公民)。

---

## 1. 探索发现:subagent 为何不是同伴

intercom 的"身份 + 投递 + 在线发现 + idle 唤醒"四件套全部架在**会话级**生命周期钩子(`SessionStart`/`PostToolUse`/`Stop`,见 `hooks/hooks.json`)与进程注册表上。subagent 走的是**会话内纵向**生命周期,四个依赖逐一不满足:

| 依赖 | 一等同伴怎么来 | subagent 的情况 |
|---|---|---|
| **身份(别名)** | `SessionStart` 生成别名、写 sid-keyed self 记录(`session:self:<sid>`)、把别名注入上下文(`ARCHITECTURE §6`) | subagent **不触发 SessionStart** → 无别名、无 self 记录。`send`/`status` 的 `from` 由 MCP server 从其进程 sid 解析、模型无从自填;非 worktree subagent 共用宿主 MCP server 进程 → 自动解析为**宿主别名**(subagent 自身无独立别名/self 记录) |
| **收消息(自动投递)** | `PostToolUse`/`Stop` 钩子读未读 → 注入会话上下文(`§9`) | 这些钩子驱动的是**宿主会话**的回合,不驱动 subagent 自己的回合 → 收不到自动注入 |
| **在线发现** | 真值源 `SessionStore.listFresh()`(Redis 心跳新鲜度) + `~/.claude/sessions/<pid>.json` 进程注册表退为本机 DEAD 快路径(`§6`) | subagent 不单独注册 pid/不写 self 心跳 → `list` 看不到它;别人发给"它别名"的私信进一个**无人读的 inbox**(`msg:inbox:<sid>`) |
| **idle 唤醒** | 一切 `wake:true` 由 `channel` server 实时 PUSH 进 `<channel>` 上下文(`§8`/`§10`) | 唤醒契约面向**交互会话**;subagent 跑到底即退出,无 channel 推送一环。本地不存在"外部注入 prompt 并触发回合"的通道 |

额外一刀:用 `isolation: "worktree"` 派生的 subagent 解析到**不同 `.claude` 锚点**(`§4` 默认 worktree 隔离),即使其他依赖都成立也落在另一个 intercom 空间,与宿主同伴完全互不可见(除非各 worktree 都设 `SCOPE=repo`)。

> 工具可见性前提:`mcp__plugin_intercom_chat__*` 须在该 `subagent_type` 的工具集内。通用 agent(`*`)有;`Explore`、`code-reviewer` 等受限 agent 默认没有,根本调不到。非 worktree 的 subagent 与宿主**同 cwd → 同锚点、同 MCP 连接、继承同 env**,故"能调到工具"时命中的就是宿主同伴那张目录。

## 2. 分方向真值表:发得出,收不进

"subagent 不能与 intercom 通信"需要**分方向**才准确:

| 方向 | 能否 | 机理 |
|---|---|---|
| subagent **→** 同伴(发送) | **技术可行,但仅限借宿主身份单向** | `send` 即往 Redis 写消息流:广播=项目室 `__project__`(`room:__project__:z`,不依赖发送方 self 记录,故确实触达全体)、私信落收件人 `msg:inbox:<sid>:new`(收件同伴钩子/channel 照常投递)。**但 `from` 由 server 自动解析为宿主别名(模型无 `from` 参数可填)**,任何回信落到**宿主**的 inbox,而非 subagent 自己 |
| 同伴 **→** subagent(接收) | **基本不行** | ① 自动投递是钩子注入**会话**上下文或 channel 推送,subagent 不跑这些钩子、无独立 channel 连接 → 无推送;② 它无 self 记录/别名 → **没有属于自己的 sid-keyed inbox**,别人无处可发;③ 退而手动 `query(as=宿主别名)` 只能"蹭宿主信箱",且 `query` 只读不推进游标/不搬消息,会与宿主的真实投递语义打架 |

**边界一句话:subagent 不是一个可寻址的独立通信方。** 它至多是宿主会话的一只"代发口"(单向播报、回路经宿主闭合),当不了能收能发的独立同伴。

### 2.1 底层机制:为什么 channel push 到不了 subagent(claude channels 必要知识)

上面「收不进」的根因是 **claude channels 机制本身的一条硬约束**,对**任何**用 `notifications/claude/channel` 做 server→session 推送的插件都成立(intercom `chat`、codex-subagent `codex`、以及未来任何 channel 消费者):

> **一个 MCP server 进程只有一条 stdout。** `server.connect(transport)` 把它绑给**会话顶层**的 Claude Code 传输。因此该 server 经 `notifications/claude/channel` 推出的任何内容,只能被 CC 渲染进**会话顶层**的上下文(`<channel source=…>` 事件)。
>
> **Task 子代理与宿主主会话共享同一个 session 级 MCP server 进程**(非 worktree 隔离时,同 pid、同 stdio 连接),**子代理没有自己的 MCP 传输**。所以即便 push 是由子代理内部的工具调用触发的,那条 channel 通知也只能落进**顶层主会话**、子代理自己**收不到**。

**含义(设计任何 server-push / channel-唤醒 特性时必须据此收窄):** server-initiated push 只对**会话顶层直接驱动**有效;子代理拿不到属于自己的 push,要给子代理用得另设计(如方案 B 的 poll 式 team 工具,或让子代理主动 poll)。

**真机实证(codex-subagent,2026-07-10 B1):** codex-subagent 给自己的 `codex` server 加了 turn-completed push nudge。一个 codex-driver **子代理**驱动 codex、其 handle 的 turn-completed nudge **落进了顶层主会话**上下文,而子代理自己的 poll 输出里**全程没有它**(子代理如实报 `saw_nudge_in_my_subagent_context=no`,顶层主会话收到了 `<channel source="plugin:codex-subagent:codex">…</channel>`)。这正是上面机制的直接证据——也是为什么 codex-subagent 的 push 显式收窄为「仅主会话内联直驱有效、driver 子代理/delegate 不受益」。

## 3. 可行方案与取舍

若将来要让 subagent 以某种方式参与协作,存在四条路径。按推荐度排列;每条注明优缺点与适用场景。

### 方案 C — 内建编排(Workflow + 返回值 + schema)　【推荐:优先用这个】

不走 intercom,用 Claude Code 既有的 parent↔subagent 一等通道:

- 父→子:Agent 的 `prompt`(派生时全量给)、`SendMessage`(续跑已有上下文)。
- 子→父:subagent 的**最终消息即返回值**,可加 `schema` 强约束结构。
- 跨子协调:**Workflow** 脚本——父收集 stage-N 结果喂给 stage-N+1(`pipeline`/`parallel`);兄弟间"通信"降解为"编排器把 A 的输出当 B 的输入"。

| 优点 | 缺点 |
|---|---|
| 零新代码;blessed、确定性、可恢复;父全程在环 | 不支持"并发兄弟跑途中实时互相反应"——背景 Agent 仅在**完成时**通知 |
| 覆盖约 90% 的 parent↔subagent 需求 | 数据流须能**预先编排**;无法表达运行期才浮现的依赖 |

**适用:** 派任务+收结构化结果、多步子结果串接——绝大多数情形。

### 方案 A — 宿主会话代理(借身份代发 / 只读)　【现状下的实用法】

subagent 借宿主别名,只读优先、必要时代发;回路经宿主闭合(详见 §4)。

| 优点 | 缺点 |
|---|---|
| 零新代码、立即可用;身份经宿主闭合不分裂 | 单向(收不进);借身份易混淆(回信归宿主) |
| 适合"子代理向同伴报点/查认领区段" | 依赖 prompt 纪律——一旦自造别名即留死信箱垃圾;`query` 蹭宿主信箱有游标语义风险 |

**适用:** 长任务里子代理定期播报进度、查"谁认领了哪段代码"再把决定交回宿主发。

### 方案 B — 另起一组 poll 式 "team" 工具　【真要双向才做】

**只复用 intercom 的原子文件底座,不复用其会话身份/钩子投递**(后两者正是 §1 的根因)。换成派生树形态:

- 独立 MCP server(如 server 键 `team`),工具 `team_send` / `team_recv` / `team_roster`。
- **身份**=父在 prompt 里显式分配的 `team_id` + `member` 串(无 `.self`、无别名生成、无 pid 注册)。
- **投递**=poll:`team_recv(team_id, member)` 读取并推进该成员游标(子代理在检查点主动调,父规定节奏)。
- **作用域**=`.claude/intercom/teams/<team_id>/`,按 team 生命周期 GC,与会话解耦。
- **无 idle 唤醒**——对编排式 subagent 是伪需求,直接删整块。

| 优点 | 缺点 |
|---|---|
| 绕开全部会话级依赖;真双向,含兄弟↔兄弟 | 新代码+新维护面+**新失败模式**(子代理忘 `team_recv`=漏消息) |
| 与 intercom 语义解耦,不污染既有模型 | 仅事件 poll、无 push;收益窄;能力与 Workflow(方案 C)显著重叠 |

**适用:** 多个并发兄弟在各自运行**途中**需对彼此进度实时反应,且数据流**无法预先编排**——窄而少见。

### 方案 D — 把 subagent 伪造成同伴(手工 `.self` + pid)　【拒绝】

父在派生前替 subagent 写 `.self/<fake-sid>.json` 并设法注册 pid,冒充一等同伴。

| 看似优点 | 致命缺点 → 判定 |
|---|---|
| 理论上能被 `list` 发现、拥有自己的 inbox | subagent **无稳定独立 pid**(共享父进程)→ `process.kill` 验活与 GC 全误判;无 SessionStart 真身份;伪造记录污染在线发现与死会话回收;脆弱依赖未文档化注册表格式。**拒绝采用** |

## 4. 现状建议(在"不加支持"前提下如何安全相处)

既然不加一等支持,只需保证 subagent **要么干净代发、要么干净绕开**,不留垃圾、不误导同伴。

**A. 要它参与(借宿主身份)** —— 派生时把这段拼进 Agent 的 `prompt`:

```
你运行在同伴 <宿主别名> 的会话内,本身不是独立同伴。
- send/status 的 from 由 server 自动回填为宿主别名,你无 `from` 参数可填、也无法自造别名;知悉消息一律归属宿主即可。
- 优先只读:用 list 看在线同伴、query 看广播/inbox 历史获取协作上下文。
- 需要播报时,send 的 message 末尾注明 "(via subagent)";任何回信只有宿主会话收得到。
- 不要调 status 覆盖宿主状态,除非你确实代表宿主在做这件事(status 原子覆盖只留最新,会冲掉宿主真实状态)。
```

**B. 要它绕开(完全不碰 intercom)** —— 三选一,按彻底程度:

1. **不授予工具(最常用)**:用工具集不含 `mcp__plugin_intercom_chat__*` 的 `subagent_type`(如 `Explore`)。调不到,零干扰。
2. **worktree 隔离(最彻底)**:`isolation: "worktree"` → 不同锚点,自动断开。
3. **prompt 明令**:通用 agent 也想用但只读——禁止 `send`/`status`,只允许 `list`/`query`。

**C. 硬约束(踩了留垃圾/误导):**

- **绝不让 subagent 用新别名 `send`**:该别名无 self 记录/心跳/pid → 同伴 `list` 看不到、回信进**死信箱无人读**(sid-keyed `msg:inbox:<sid>` 无对应读者);且因从无注册,死会话 GC 也照顾不到,成游离残留。
- **不让 subagent 武装单例标记**:唤醒契约现面向交互会话经 channel 推送(`§8`/`§10`),subagent 无独立 channel 连接、武装无意义,还可能抢宿主会话本地标记。
- **要并发独立同伴,就开真正的交互会话**——别让 subagent 伪装横向同伴。

## 5. 重启该决策的条件

仅当出现**反复的、无法用 Workflow(方案 C)预先编排的并发兄弟实时协调需求**时,才重新评估;届时走**方案 B**(独立 server、不复用 intercom 身份/投递),并以 brainstorm + 验收正式立项。在此之前,本插件对 subagent 的立场是:**非同伴,不加支持**(`ARCHITECTURE §15` 约束与非目标的延伸)。
