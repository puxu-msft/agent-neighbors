# Deferred Backlog — codex-subagent / 推迟清单

推迟的候选特性、已裁定不做的边界、standing follow-ups。每条含背景 + 判定/现状 + 触发或建议做法,便于将来直接评估或实施。变更史见 [../CHANGELOG.md](../CHANGELOG.md),现状见 [ARCHITECTURE.md](ARCHITECTURE.md),前瞻见 [ROADMAP.md](ROADMAP.md)。

---

## A. 候选未来大特性(deferred,保留设计上下文)

来自 active-messaging spec 的 `record-not-adopted`:v4 主动发声轮次把范围收在**通道 ①(codex→Claude 内联主动消息)**,以下方向**延后但保留设计上下文**、非丢弃。

### A-1. 通道 ② — codex 作独立 intercom peer

**背景**:residency-scoped、N 会话、Redis-backed 的 codex peer(异于本私有 MCP 面的 task-scoped 单会话)。

**现状**:大部分已由 codex-broker 现有 intercom-peer 面实现(`claude-remote-3rd/codex-broker/src/bus/intercom.mjs`:synthetic sid/alias/beat<45s/inbox)。

**建议做法**:未来构建时**复用那个 daemon**,而非把 Redis 塞进零-Redis 的 MCP 面(ADR-034 拓扑边界)。其 http-face 身份路由应走「传一个真实可溯的 id」方向,不自铸 token。参见 [active-messaging spec §3](../../../claude-remote-3rd/docs/spec/2026-07-10-codex-active-messaging.md)。

### A-2. 通道 ③ — codex-driver 子代理增强

**背景**:一个驱动 codex 的子代理只能长轮询 codex 输出(**路由墙**:外部进程写不进子代理的 `pendingMessages`);driver↔main 走内置 `SendMessage`。

**reflection note**:「driver 用 native `request_user_input` 做双向 ask」这半是**零新增传输**的,③ 建时应优先做这半。

**触发条件**:需要子代理形态的 codex 驱动具备主动向 main 提问能力时。

### A-3. 容器化 sandbox(**未排期**)

**背景**:比 codex 原生 `sandbox` 模式更强的隔离——把 codex / app-server 关进容器。user-requested,但**当前不被 sandboxing 阻塞**。

**现状**:§5 spec 只整理了 native `sandbox`-enum no-op(P0-1);容器机制是**独立的未来线**,未排期、未构建。

**建议做法**:未来单独立项;参见 [§5 spec](../../../claude-remote-3rd/docs/spec/2026-07-07-codex-driver-face.md)。

### A-4. Windows 支持(not now,addable on request)

**背景**:模块 ADR 姿态默认 POSIX——`kill(-pid)` 组语义仅 POSIX,非 Linux 主机上 sweep 的 `/proc` 验返回 false、组杀退化为直杀(**现状降级机制见 [ARCHITECTURE.md §5](ARCHITECTURE.md)**,此处只记前瞻)。

**判定**:**不是硬排除**——可能性留开;非现在构建的、按需驱动的线。对齐 sibling intercom `deferred-backlog.md` 第 2 条(Windows `bash` 包装可用性)的先例。

**触发条件**:用户需要原生 Windows CC 支持时。

**建议做法**:适配 group-reap + `/proc`-verify 接缝——Windows-native 进程树 kill + 非-`/proc` liveness 检查。

### A-5. 完整 consumer registration / receive-ownership 子系统

**结案边界**：C1 已结案为拓扑契约 D1-A，不是遗留 bug。当前受支持终态是顶层 inline driver 可走 channel push，子代理必须 pure-pull；现有 legacy handle 的单 cursor 与单 push consumer 拓扑一致。

**未来目标**：仅当产品要正式支持「一个 handle 被主会话与多个子代理独立交付」时，才另立完整大线。MCP 调用本身没有可靠调用者身份，只增加 named cursor 或单个 `consumer_id` 是伪根治：它无法统一 receive mode/categories、push ack、overflow、completion collection 与 reap ownership，也不能保证 handle/ring 回收后的可达性。

**完整方案要素**：consumer registration token 与显式 receive owner；per-consumer cursor、mode/categories、full-push ack 与 overflow/gap 状态；consumer token 租约、TTL/GC 与容量限制；collection/reap policy 对 legacy consumer、receive owner 和全部已注册 consumer 的权威裁决。需要先写独立 spec/ADR，再整体设计和迁移，不得以 best-effort replay escape hatch 冒充可靠多消费者交付。

**设计指针**：[consumer cursor / resume gate spec §4 与 §8](../../../claude-remote-3rd/docs/spec/2026-07-18-codex-deepfix-consumer-cursor-and-resume-gate.md)。对应候选 A5 / 裁决 D1-C；它是未来 multi-consumer 能力，不是 C1 的未修缺陷。

---

## B. 已裁定不做 / out of scope(保留理由与边界)

### B-1. `RUNTIME`-not-on-PATH self-check(不可探测,已论证)

`.mcp.json` command **与** SessionStart 钩子都是 `bash run-js.sh …`,若 runtime 全不可用,报告它的那个进程本身就不 spawn——Claude Code 直接暴露 transport spawn 错误。**codex** 二进制不在 PATH 时(ENOENT)同样由 transport spawn app-server 时自然报错暴露(无专门预检——[ARCHITECTURE.md §5](ARCHITECTURE.md) 记「无 auth precheck」的理由)。

### B-2. app-server death 时 reject held gates(deferred as harmless)

transport 已死、无从回复。handle attach 后 held gate 已由 `pinGate()` 清掉 session timer，连接死亡只设置 `connectionDead`，不会重装 timer；实际清理由下一次 `ll_open` 触发 `_resetDead()` / connection close 完成。主动 reject 仍只是让死亡时清理更对称；下一次打开前 gate 已无法回答、也不继续计费，不改变可恢复性，故暂缓。

### B-3. multi-Claude-shared codex(拓扑边界)

多 Claude 共享一个 codex 是 intercom **peer** 面的拓扑(N 会话、residency-scoped),不是本私有 task-scoped 面。**该拓扑的建设方向见上 [A-1](#a-1-通道--codex-作独立-intercom-peer)**;此处仅记「本私有面不实现此拓扑」的边界。

### B-4. idle 会话的 hook-bridged push fallback(deferred seam)

capability-declared self-emit push(server → 自己 host 会话的 stdout,经 `notifications/claude/channel`)已 shipped(见 CHANGELOG + ARCHITECTURE §4)。范围外的是**hook-bridged** fallback——去够到一个 server-emit 到不了的**真 idle** 会话,需 server↔hook bridge(intercom 用 Redis;codex-subagent 无 Redis)。deferred seam,参见 [push-registry spec §4/§7](../../../claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md)。

---

## C. Standing follow-ups(小 / 非关键 / 待真机或 CI)

- **历史 spawn async parity 真机 follow-up**（来源 spec [2026-07-11-codex-delegate-async-parity §5](../../../claude-remote-3rd/docs/spec/2026-07-11-codex-delegate-async-parity.md)；当前实现已演进为 accepted `TURN_COMPLETED`／synthetic timeout 的通用 completion，成功 interrupt 不生成 completion；以下条目按新架构重验）：
  - **① 完成/gate 帧真机渲染归属**。完成帧 / gate 帧在真 channel-patched claude 顶层的渲染与归属(内联直驱 vs 子代理发起落顶层),延续 push 路由墙的真机口径(P-D0),需一个真 patched CC + 真 codex 的 billed E2E 坐实。
  - **② codex 原生 gate 是否 self-default**。gate-yield 里插件已 pin 住 gate 心跳(`session.pinGate` 取消插件层 self-default),但 codex app-server 是否对久未答 gate 有**自己的** native self-default 未知——若有,pin 心跳需覆盖它(拉长/续期)。billed 探。
  - **③ durable resume 的真 rollout 存活**。reap-persist 快照机制已删除；真机验收对象改为 `ll_resume(thread_id)` 恢复完整 conversation context 后能继续问回此前结论，而不是读取不完整的 text snapshot。
  - **④ terminal ownership/turnId 真机核**。completion 唯一生成依赖 accepted lifecycle 的 turn ownership 与 app-server 每 turn 唯一 `turn.id`；真机顺带确认续期不会误去重。
- **capability real-CC negotiation 在 $0 下未证**。SDK 1.29.0 的 `assertNotificationCapability` 对自定义方法无 default-throw,故「真 patched CC 是否从声明的 capability 协商 `claude/channel` push」在零成本下不可证——类比「RESP3 wire needs redis-up CI」,待一个真 patched CC 环境验。
- **resume pre-attach 真实 wire 时序待复核**。孤儿 gate／replay 丢失窗口已采用 session-before-RPC 同步接缝根治：connection 原子预注册 session 后同步调用 `onSessionPrepared(session)`，manager 在 hook 返回前构造并订阅不可见的 provisional handle，RPC 成功后发布同一实例；失败／超时先 unsubscribe，再 `session.close()` safe-default held gates，最后 compare-delete session，并释放 label/thread reservation。该路径覆盖所有 session 已接受并 emit 的 replay 事件，不另建 gate 特路；`GATE_TIMEOUT_MS` 仍以默认 30 分钟作为 orphan/unmanaged gate backstop。尚待的仅是真实 app-server 是否稳定在 `thread/resume` response 前 replay held gate 的 billed wire 复核；[`probe-resume-edges.mjs`](../../../claude-remote-3rd/codex-broker/scenarios/probe-resume-edges.mjs) 现有结果仍 inconclusive。
- **driver tool-scope 收窄块**。`codex-driver.md` 的插件模式前缀 `mcp__plugin_codex-subagent_codex__*` 已 live-confirmed；当前按用户偏好保持 inherit-all，least-privilege 需要时可应用文档中的低层 `ll_*` 收窄块（下次 `/plugin` 重装生效）。
- **push 测试硬化 minors**。断言 turn-start debounce reset;断言 `emitPush=true, notify=null` 的 no-op 路径。
