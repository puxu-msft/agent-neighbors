# Neighbors 协作增强设计 v4（定稿）：同步请求/应答 + 资源区段锁 + 心跳

# Neighbors 协作增强设计 v4（定稿）：同步请求/应答 + 资源区段锁 + 心跳

> ⚠️ **已归档·时点快照(仅供溯源)。** 这是锁/心跳/同步请求的早期定稿（5 路 audit + 3 路心跳复审）：架在「一般化条件 watcher（`watch.mjs` 注入谓词）+ 心跳寄生 `.self` + transient watcher 武装/打拍」上，等待 = 工具返回武装命令 + 会话 `Bash(run_in_background)` 武装 + 让出回合。
> **现状：部分沿用、等待机制整体被取代——**资源区段锁（advisory，path 前缀冲突 + 捕获-rename steal 的 POC 结论）、三态存活（ENGAGED/AMBIGUOUS/DEAD）、`canonicalizeResource`/分段重叠等承重原语沿用至今，但**整个「watcher 武装 + transient watcher + reply-wait」子系统已删除、被 channel 中心架构取代**：`lock(wait)` 改为**同步阻塞 MCP handler**（`WatchPort.waitForChange`，后去自定超时、接 MCP abort），`send(expects_reply)` 消解为**纯线程化标记**（无等待机械），唤醒收口到 **channel 推送 + MCP-beat 单一存活源**；锁后增 **op/path 双命名空间 + 订阅 + 原子交接（06-17）+ subscribe-wake（06-23）**；存储迁 Redis（`locks/<id>.json`→`lock:<id>` 键、单 Lua 原子），FS `O_EXCL`+`rename` 契约已非主路径。工具名 `lock_acquire`/`lock_release`/`lock_list`→并入单 `lock(action=…)` + `lock_list` 并入 `list`。当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §10/§11 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 已被取代的命名/机制：`watch.mjs` 的 `runWatcher`/`runCondition`、`watcher-run.mjs --reply-to/--lock-free`、transient watcher、reply-wait、`armReplyWait`、心跳寄生 `.self`（现 Redis SessionStore beat_ts）、`lock_acquire/release/list`、`MAX_TRANSIENT_WATCHERS`/`REQUEST_DEFAULT_TIMEOUT` 配置。

> 状态：**定稿（5 路 audit + 3 路心跳复审，进入实现）**。实现后转时点快照，当前实现以 `docs/ARCHITECTURE.md` 为准。
> 演进：v1→v2 五视角 audit 加固；v2→v3 引入心跳/意图/死锁检测；**v3→v4 复审后大幅简化**——心跳寄生 `.self`、只等待时打拍、砍死锁检测、锁租约由 beat 自动续约。审计记录 §11。
> 底座：idle 唤醒（ARCHITECTURE §8）、inbox/`reply_to`（§4/§6）、在线发现/pid 验活（§5）、GC（§9）、配置（§10）。

## 0. 目标与范围

协作（同用户/同仓/非对抗）模型下，给并发邻居会话两类新交互，统一架在**一般化条件 watcher + 心跳（寄生 `.self`）**上：

- **请求/应答（类同步）**：发请求 → 让出回合 → 应答到达/超时/对端失活时被唤醒。
- **资源区段锁（advisory）**：认领路径前缀 → try/wait → beat 自动续约的租约 + pid 兜底 → 释放 → 列表。

## 1. 硬约束

- ~~只有会话 `Bash(run_in_background)` 能武装 harness 跟踪任务；MCP/钩子不能代武装/唤醒。"等待"=工具返回武装命令 + 会话武装 + 让出回合。~~（现：`lock(wait)` 改同步阻塞 MCP handler、`expects_reply` 消解为线程化、唤醒经 channel 推送；watcher 武装模型已删。）
- MCP 拿不到 session_id：身份用自报 alias，存活用心跳（§3）。
- **进程级存活 ≠ Claude 循环在推进**（心跳天花板，§3）。

## 2. 公共底座：一般化条件 watcher（重构 `scripts/lib/watch.mjs`）

注入谓词，非命名枚举（A-H1）。`watch.mjs` 不含业务语义；条件由工厂提供 `{ watchDirs, predicate, earlyExit }`：

```
runWatcher(sid, { watchDirs, predicate, timeoutMs, tickMs, onTick }) → { why }
```

| 工厂 | watchDirs | predicate | earlyExit（tick 复查） | 打拍 |
|---|---|---|---|---|
| `unread`（ambient/idle 唤醒，**不变**） | `inbox/new`+`broadcast` | `hasUnread` | — | **不打拍**（保持 §8 零开销） |
| `reply(alias,reqId)` | `inbox/new`+`inbox/cur` | 存在 `reply_to===reqId` | `responder-gone`：对端 DEAD | tick 打拍 `state=waiting` |
| `lockFree(key)` | `locks/` | 与 key 冲突的存活锁全消失 | `holder-gone`：持有者 DEAD | tick 打拍 `state=waiting` |

**强制项（audit）**：

- **仅 transient（reply/lock）watcher 带 `tick`**：① 驱动 `*-gone` 早退（纯事件驱动对端"无文件事件消失"永不复查 → 早退空头支票，活性 C1）；② 顺带打拍（§3）。**ambient `unread` watcher 一行不改、不加 tick**（复审架构 H1：不回归 §8 零开销、不税全体 idle 会话）。
- transient 非 0 兜底 timeout，独立于业务 TTL（活性 C2）。
- reply 谓词扫 `new ∪ cur`（并发 H3，防 PostToolUse `commit()` 移走应答漏判）。
- lockFree 非单调：arm-before-scan + arm 后复查 + tick 三重兜底（并发 H2）。
- ambient 单例 `.watch/<sid>.pid` 不动；transient 放 `.watch/<sid>/<condHash>.pid`，`wx` 抢占 + 删前比对自身 pid（并发 M4）。
- 每会话 transient 上限 `MAX_TRANSIENT_WATCHERS`=4（安全 H4）。
- transient = 一次性、不 re-arm（API H3）；"继续等"=重调工具。仅 ambient 保留 re-arm nudge。
- 退出输出：`NEIGHBORS_WATCH_FIRE cond=<c> why=<...> → <下一步含可读参数>`；`why` 分词：`reply-arrived`/`lock-maybe-free`/`timeout`/`responder-gone`/`holder-gone`。

## 3. 心跳与意图（寄生 `.self`，复审架构 C1）

**不另起目录**。`identity.writeSelf` 扩字段：`.self/<sid>.json = { alias, session_id, ts, beat_ts, state }`，`state ∈ active | waiting`（坍缩，不带 resource/reqId——死锁检测已砍）。

- **谁打拍**：活动期 hook（SessionStart/PostToolUse/Stop，已在跑，顶部无条件刷 `beat_ts`+`state=active`，近免费）；等待期 transient watcher 的 `onTick`（刷 `beat_ts`+`state=waiting`）。**纯空闲非参与者不打拍**（beat_ts 冻结在末次活动）。
- **存活阶梯 `isAlive(alias)`**（经 `onlineAliases`/`.self`，复用 §5）：
  1. `beat_ts` 新鲜（`now-beat_ts < HEARTBEAT_TTL`，~30s）→ **ENGAGED**（活动/等待中）。
  2. beat 陈旧 + pid 存活 → **AMBIGUOUS**（空闲/离开/卡死）：保守视活，不据此回收，交租约 TTL。
  3. beat 陈旧 + pid 死 → **DEAD** → 回收。`*-gone` 仅此触发。
- **天花板（显式约束）**：本环境"刻意空闲/等待"与"循环卡死"进程层同态——心跳确定性检测崩溃/退出/遗弃 + 携带活动新鲜度，但**不证明循环在推进**（只有 hook 能证，空闲等待时主循环不跑）。空闲覆盖靠 pid 兜底（AMBIGUOUS）。
- `onlineAliases()` 顺带返回 `state`/`beat_ts`；`list` 显示「active/waiting · 心跳新鲜度」（复用 timefmt）。GC 不新增路径（随 `.self` 清）。

## 4. 请求/应答

- 复用 `reply_to`。`send` 加可选 `expects_reply:boolean`、`timeout_s:number?`。
- 渲染**中性**：「#xxxxxx 期待回应（无相关信息可不回，发起方会超时自决）」（API L2，不施压）。
- 工具返回：新消息 id + 武装命令（`watcher-run.mjs <sid> <alias> --reply-to <reqId>`，CLI 内部）+ 截止（`timeout_s`/`REQUEST_DEFAULT_TIMEOUT`）+ 机械指令「现在仅 run_in_background 武装并结束本回合」。
- 唤醒：`reply-arrived` → 无需动作，应答由 deliver 注入直接读；`timeout`/`responder-gone` → 自决。
- 无阻塞工具、无显式拒绝信号（YAGNI）。

## 5. 资源区段锁（advisory，flat 工具）

工具（API H1，扁平）：~~`lock_acquire(resource, wait=false, ttl_s?, note?, from)`、`lock_release(resource, from)`、`lock_list()`~~（现：合并为单 `lock(action="acquire"|"release"|"subscribe"|"unsubscribe", op|path, …)`，只读查看并入 `list`）。**无 `lock_renew`**——租约由持有者 beat 自动续（下）。

- **身份/存活**：`from`=自报 alias。记录 `{ resource, holder_alias, acquired_ts, ttl_s, note }`（无 sid、无 renew_ts）。
- **租约（复审综合）**：锁有效 ⟺ `isAlive(holder_alias)≠DEAD` **且** 持有者 `beat_ts` 在 `LOCK_HOLD_TTL`（分钟级，默认 1800）内新鲜（**或** `ttl_s>0` 时另受其约束）。持有者活动期 hook 自动刷 beat = 自动续约；空闲超 `LOCK_HOLD_TTL` 未活动 → 视同遗弃可回收。**免手动 renew**（API M2）。
- **规范化（单点 `canonicalizeResource`，安全 H1）**：白名单 `^[A-Za-z0-9._/-]+$` → 统一 `\→/` → `path.posix.normalize` → normalize 后断言非 `..`/`/../`/绝对 → 去尾 `/`、拒空/根。acquire/release/overlap/哈希全走它。
- **存储**：`locks/<lockId>.json`，`lockId=sha256(canonical).slice(0,16)`；字面 `resource` 存内。
- **重叠（独立 `lib/lockoverlap.mjs`，安全 H3）**：分段 `conflict(A,B)=isPrefix(segs A,segs B)||isPrefix(segs B,segs A)`；单测必覆盖 `src/au`↔`src/auth`(不冲突)、`src/auth`↔`src/auth/login`(冲突)、`src`↔`srcx`(不冲突)、根禁用。
- **获取**：
  - 扫 `locks/` 找重叠；冲突锁若可回收（持有者 DEAD 或超租约）→ acquire 主路径**就地回收**（活性 H1，不靠 SessionStart GC）。
  - 无冲突 → `createJsonExclusive`（`wx` 原子建，新原语进 store.mjs）。
  - 冲突且持有者 ENGAGED/AMBIGUOUS → `wait=false` 返回「❌ 未持有；持有者 <alias>（state…）」；`wait=true` 返回 `lockFree` 武装命令（**可读 resource** 非 hash，API H2）+ 非 0 截止 `LOCK_WAIT_TIMEOUT`。
  - 冲突但可回收（DEAD 或超租约）→ **steal = 捕获-rename（A2，POC 实测，见 `exp/lock-poc/FINDINGS.md`）**：`rename(锁 → locks/.cap/<lockId>.<nonce>)`——**rename 对"源"独占（只能被移走一次），他人得 ENOENT**；捕获成功 → 丢弃内容 → continue 循环重试 `wx`（捕获者 wx 成功、余者 EEXIST 再读到新持有者）。**严禁 `rename 到共享目标 + 读回校验`**——POC 实测其灾难性（rename 对目标是替换非独占，~半数竞争者双判持有）。
  - acquire/steal 统一为一个重试循环：`wx 建 → EEXIST 读持有者 → 活则 contend/wait、陈旧则捕获-rename 后 continue`。
- **释放**：`from===holder_alias` 才删（先校验再 unlink，安全 H2）；否则 no-op + 明确返回。`unlink` 唤醒等待方。
- **死锁**：**不做检测器**（复审架构 H2/并发/活性一致：分布式无协调环检测在最终一致文件上极难做对，协作模型下收益≈零）。靠 `LOCK_WAIT_TIMEOUT` 兜底 + 唤醒重试失败时提示「可能互等 → 改 broadcast 协调或换区段」。
- **返回文案（API C1 关键）**：每个 lock 返回以互斥句开头——`✅ 你现在持有 <resource>` / `❌ 你未持有；…`；acquire 成功附预填 `lock_release(resource="<resource>")`。**强约定写进返回文案本身**：「`lock-maybe-free` 唤醒只意味可再试、你**尚未持有**；必须再调 `lock_acquire(wait=false)`，返回 ✅ 才可进入」。
- **`gcLocks`（gc.mjs）**：SessionStart 顺带清可回收锁，复用 `gcDeadSessions` 注册表-空守卫 + 活别名保护。
- **zod 边界**（安全 M1）：`resource` 正则+限长、`wait` bool、`ttl_s` 非负、`note` 限长、`from` 走 `aliasField`。

## 6. 失败模式矩阵（v4）

| 模式 | 缓解 |
|---|---|
| 应答方忙/拒/死 | tick 复查 → DEAD 则 `responder-gone` + 非 0 兜底超时 |
| 锁持有者崩溃 | acquire 就地回收（DEAD）+ 等待方 tick `holder-gone` + gcLocks |
| 持有者空闲忘释放 | beat 超 `LOCK_HOLD_TTL` 未刷 → 视同遗弃可回收（自动，免 renew） |
| 僵尸锁（无人开新会话） | 每次 acquire 扫冲突即回收，不依赖 SessionStart |
| re-arm 漏失 | transient 一次性、不 re-arm；"继续等"=重调工具 |
| 死锁（互等） | `LOCK_WAIT_TIMEOUT` 兜底 + 重试提示改协调（不做检测器） |
| steal 竞态 | 仅偷 DEAD/遗弃者 + rename+读回校验 → 单一胜者 |
| lockFree 漏唤醒 | arm-before-scan + tick 兜底 |
| reply 被移走漏判 | reply 谓词扫 `new∪cur` |
| 规范化漂移→双持有 | 单点 `canonicalizeResource` + json.resource 比对兜底碰撞 |
| 循环卡死但 pid 活 | 天花板：心跳不区分于空闲；靠 TTL/超时兜底，不声称可检测 |

## 7. 配置

「liveness 兜底超时」类（0=挂死 → 强制非 0、传 0 钳到默认）：

| 键 | 类型 | 默认 | 类别 | 作用 |
|---|---|---|---|---|
| `HEARTBEAT_TTL` | 秒 | `30` | liveness | beat 新鲜窗口（容长工具调用）；transient tick 取 ~1/4 |
| `REQUEST_DEFAULT_TIMEOUT` | 秒 | `300` | liveness | 请求等待兜底；`timeout_s` 覆写（钳非 0） |
| `LOCK_WAIT_TIMEOUT` | 秒 | `120` | liveness | 锁 wait 兜底（独立业务 TTL） |
| `LOCK_HOLD_TTL` | 秒 | `1800` | 限制 | 持有者无活动多久后锁可回收（beat 自动续约的窗口） |
| `MAX_TRANSIENT_WATCHERS` | 数 | `4` | 限制 | 每会话并存 transient 上限 |

锁/请求是显式调用能力，无 enable 开关；心跳随活动/等待自动维持。

## 8. YAGNI / 非目标

砍：跨多锁原子获取、公平/优先队列、锁升降级、共享/排他多模式（仅排他）、显式拒绝/ack、nonce-register、持久 waiter 注册表、**死锁检测器**（复审砍）、**手动 lock_renew**（beat 自动续约）、独立 `heartbeat/` 目录（并入 `.self`）、**全体 idle 会话常态打拍**（只等待时打拍）。

## 9. FS 契约：锁/心跳依赖本地 POSIX FS 原子 `O_EXCL`+`rename`；NFS/overlay/WSL DrvFs 不保证 → 拒绝锁功能或告警（ARCHITECTURE §12）。

## 10. 测试计划（TDD）

- 叶子单元（无依赖，先写）：`canonicalizeResource`（`./`/`a/../b`/绝对/反斜杠/空/根）；`lockoverlap`（上述边界）；`createJsonExclusive`（`EEXIST`）。
- 心跳：`.self` 扩字段读写；`isAlive` 三态（beat 新鲜度 × pid 活死）；hook/tick 刷 beat。
- 锁：**捕获-rename steal**（源独占；N 偷死锁恒 1 胜，已 POC `exp/lock-poc/`）；就地回收；租约 beat 续约/遗弃回收；持有判定文案互斥；reply 谓词 `new∪cur`；`*-gone` 仅 DEAD。
- 集成：两会话锁争用（try/wait/steal）；请求/应答往返 + 超时 + 对端失活；transient 上限。复用 `registerActive`/`registerRaw` + 造新鲜/陈旧 beat。

## 11. 审计与复审记录（2026-06-15）

- 主 audit（5 路）：架构/并发/活性/安全/API。关键：活性——纯事件驱动致 `*-gone` 失效须 tick + 非 0 兜底（促成心跳）；并发——steal 须 CAS、reply 扫 new∪cur；安全——单点规范化、分段重叠、alias 身份；API——flat 工具、可读武装命令、`lock-maybe-free≠已持锁`、transient 不 re-arm。
- 心跳复审（3 路）：① 寄生 `.self` 不另起目录；② 只等待时打拍、ambient 不动；③ **砍死锁检测**（分布式环检测难做对、协作模型收益≈0）；④ `state` 坍缩、锁租约由 beat 自动续约、steal 仅偷死/遗弃者。
- 原始 audit/复审不入仓（同 `exp/` 惯例，仅本地）。
- **承重原语 POC**（`exp/lock-poc/`，入仓）：实测 `wx`/`mkdir`/`rename-源` 原子独占 ✅、`fs.watch`-unlink 可靠 ✅；**揪出 v3/v4 一度采用的 `rename+读回校验` steal 灾难性崩坏（~半数双持有）**，改为实测正确的**捕获-rename（源独占）+ wx**（方案 A2）。详见 `exp/lock-poc/FINDINGS.md`。

## 12. 实现顺序（TDD，分模块每步测试绿）

1. **叶子**：`canonicalizeResource`（入 paths.mjs）、`lib/lockoverlap.mjs`、`store.createJsonExclusive` —— 纯函数，先 TDD。
2. **心跳**：`identity.writeSelf` 扩字段 + `lib/heartbeat.mjs`（`beat`/`isAlive` 三态）+ hook 打拍落点。
3. **条件 watcher**：重构 `watch.mjs` 注入谓词 + transient tick/打拍；`watcher-run.mjs` 加 `--reply-to`/`--lock-free`。
4. **锁**：`lib/locks.mjs`（acquire/release/list + steal + 就地回收）+ `gcLocks` + MCP `lock_*` 工具。
5. **请求/应答**：`send.expects_reply` + reply 渲染 + 武装返回。
6. 全量测试绿 + 更新 ARCHITECTURE.md / CHANGELOG。
