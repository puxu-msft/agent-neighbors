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

---

## B. 已裁定不做 / out of scope(保留理由与边界)

### B-1. `RUNTIME`-not-on-PATH self-check(不可探测,已论证)

`.mcp.json` command **与** SessionStart 钩子都是 `bash run-js.sh …`,若 runtime 全不可用,报告它的那个进程本身就不 spawn——Claude Code 直接暴露 transport spawn 错误。**codex** 二进制不在 PATH 时(ENOENT)同样由 transport spawn app-server 时自然报错暴露(无专门预检——[ARCHITECTURE.md §5](ARCHITECTURE.md) 记「无 auth precheck」的理由)。

### B-2. app-server death 时 reject held gates(deferred as harmless)

transport 已死、无从回复;held gate 会在 `GATE_TIMEOUT_MS` 自 default,或下次 `codex_start` reset 时清掉。纯 interrupt/close 对称性,零运营收益。

### B-3. multi-Claude-shared codex(拓扑边界)

多 Claude 共享一个 codex 是 intercom **peer** 面的拓扑(N 会话、residency-scoped),不是本私有 task-scoped 面。**该拓扑的建设方向见上 [A-1](#a-1-通道--codex-作独立-intercom-peer)**;此处仅记「本私有面不实现此拓扑」的边界。

### B-4. idle 会话的 hook-bridged push fallback(deferred seam)

capability-declared self-emit push(server → 自己 host 会话的 stdout,经 `notifications/claude/channel`)已 shipped(见 CHANGELOG + ARCHITECTURE §4)。范围外的是**hook-bridged** fallback——去够到一个 server-emit 到不了的**真 idle** 会话,需 server↔hook bridge(intercom 用 Redis;codex-subagent 无 Redis)。deferred seam,参见 [push-registry spec §4/§7](../../../claude-remote-3rd/docs/spec/2026-07-10-codex-subagent-push-registry.md)。

---

## C. Standing follow-ups(小 / 非关键 / 待真机或 CI)

- **codex_spawn async parity — 3 条真机 billed follow-up**(spec [2026-07-11-codex-delegate-async-parity §5](../../../claude-remote-3rd/docs/spec/2026-07-11-codex-delegate-async-parity.md);$0 契约已全绿、Tier 23–28,以下**只能真机验**):
  - **① 完成/gate 帧真机渲染归属**。完成帧 / gate 帧在真 channel-patched claude 顶层的渲染与归属(内联直驱 vs 子代理发起落顶层),延续 push 路由墙的真机口径(P-D0),需一个真 patched CC + 真 codex 的 billed E2E 坐实。
  - **② codex 原生 gate 是否 self-default**。gate-yield 里插件已 pin 住 gate 心跳(`session.pinGate` 取消插件层 self-default),但 codex app-server 是否对久未答 gate 有**自己的** native self-default 未知——若有,pin 心跳需覆盖它(拉长/续期)。billed 探。
  - **③ reap-persist 快照的真 rollout 存活**。`after-completion` 回收前落盘的蒸馏快照(registry `upsertSnapshot`)在**真 rollout 磁盘**上跨进程 / 跨会话的存活性,$0 只验了内存 Map + resume-back leg(合并 fake 连接器);真机需验 `codex_resume(thread_id)` 在真 rollout 下拿回落盘快照。
  - **④ (dedupe)turnId 唯一性真机核**。完成帧去重键 `(handle, turnId)` 依赖 app-server 每 turn mint 唯一 `turn.id`($0 fake 已镜像此行为)。真机核实 app-server 从不复用 turnId(否则合法续期帧会被误去重)——低风险、随 billed E2E 顺带验。
- **capability real-CC negotiation 在 $0 下未证**。SDK 1.29.0 的 `assertNotificationCapability` 对自定义方法无 default-throw,故「真 patched CC 是否从声明的 capability 协商 `claude/channel` push」在零成本下不可证——类比「RESP3 wire needs redis-up CI」,待一个真 patched CC 环境验。
- **gate-replay-on-resume 待再探**。[`probe-resume-edges.mjs`](../../../claude-remote-3rd/codex-broker/scenarios/probe-resume-edges.mjs) 里此项 inconclusive(小 prompt 未诱出 gate);一个可靠诱发 gate 的 billed 再探是 standing follow-up(spec P1-8)。
- **driver tool-scope 收窄块**。`codex-driver.md` 的插件模式前缀 `mcp__plugin_codex-subagent_codex__codex_*` 已 live-confirmed;当前按用户偏好保持 inherit-all,least-privilege 需要时可随时 apply 那个现成的 `tools:` 收窄块(下次 `/plugin` 重装生效)。
- **push 测试硬化 minors**。断言 turn-start debounce reset;断言 `emitPush=true, notify=null` 的 no-op 路径。
