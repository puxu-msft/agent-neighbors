# Plan — codex-subagent B 档加固(stale-handle 看门狗 + auth TTL + codex-PATH 错误)

> **⚠️ 部分反转(2026-07-12):** 本计划交付的 **auth 预检**(`makeAuthCheck` 工厂 + `CODEX_AUTH_TTL_MS` 成功 TTL 缓存 + ENOENT 分支,下 §落点)已被**整体移除**——配置 codex 是使用者在插件外的职责,`codex login status` 与真实 endpoint 可用性正交、查了会误导。理由与范围见 [ADR-034 的 2026-07-12 dated 反转注解](../decisions/2026-07-04-codex-mcp-face.md)。本文档其余部分(看门狗、codex-PATH 错误经 transport 自然暴露)仍有效;下文对 auth 预检的描述仅作历史记录。
>
> **状态:已实施完成(2026-07-06)。** 实现 commit `01f6d3d`、测试 commit `899d48f`;活文档已回写(本插件 ROADMAP、codex-broker README 第四张面段落)。经**两轮独立对抗复审**(见文末),C1/C2/C3/S1/S2/S3/S4/S5 全 AGREED,NEW-ISSUE D/A + else-if 优先级已并入并有回归锁自证。
>
> 源在 `claude-remote-3rd/codex-broker/src`,`plugins/codex-subagent/` 是 drift-guarded vendored 拷贝(改源→`bun scripts/sync-core.mjs`→`bun test-selfcheck.mjs`)。

## Context / 为什么做

`codex-subagent`(codex-broker 第四张面)2026-07-06 已落地 review-hardening 的 P1/P2/P4/P6 主体。本批处理剩余「近期未采纳」里**不依赖 §5 driver-face 平台 PoC**、可独立推进的三个操作缺口:

1. **无人照看 / 卡死的 turn 无自动上界(REVIEW P3 + P6 per-turn 看门狗)。** handle 存活于会话级 manager;驱动它的上下文中途消失后没人 poll/answer,gate 要跑到 30min 自默认、runaway/wedged turn `activeTurnId` 永久非空、无上界(可能计费/改文件)。
2. **auth 预检每次死连接重连都 `spawnSync`(REVIEW P6)。**
3. **codex 二进制不在 PATH 时报误导错误。** 旧 `res.status !== 0` 把 spawn 的 ENOENT 误报成「not authenticated」(实测:bun `res.status===undefined`、node `===null`,均误报)。

**不采纳项(record-not-adopted):**
- **RUNTIME 不在 PATH 自检**——hook 与 MCP server 的 command 都是 `${user_config.RUNTIME}`,负责检测的进程本身就 spawn 不起来,由 Claude Code 报传输层错;不可自检。真正可检测的是 codex 二进制,已并入第 3 项。
- **app-server 死时主动 reject held gate(REVIEW P6)**——transport 已死、回复发不出,纯一致性、零操作收益,记为已知推迟项。

## 显式决策 —— stale turn 的 4 档分档策略(S1)

「有 open gate」与「有 running turn 无 gate」两种 stale 危害不对称,合并同一短阈值 auto-interrupt 会误杀合法长 turn。细化为分档(让「无人照看上界」更精确、不砍功能):

| 情形 | 判据 | 动作 |
|---|---|---|
| 有 open gate 且无人照看 | `gates.size>0 && idle≥STALE_HANDLE_MS` | reject 本 handle held gates(安全默认 decline,不依赖活跃 turn)+ interrupt → `stale`(reason=gate) |
| running 无 gate、无人照看、**且已长** | `running && idle≥STALE && turnAge≥TURN_STALLED` | interrupt(上界,停表)→ `stale`(reason=runaway) |
| running 无 gate、无人照看、但**还短** | `running && idle≥STALE && turnAge<TURN_STALLED` | 只 `stale`(reason=unpolled)、不 interrupt(健康短 turn 自然完成、自限) |
| running、**有人照看**、但 turn 太久 | `running && !idle && turnAge≥TURN_STALLED` | 只 `turn-stalled`(长 turn 合法,交模型/驱动决定) |

- `idle = now-lastActivityAt`、`turnAge = turnStartedAt!=null ? now-turnStartedAt : null`。
- **NEW-ISSUE D:liveness = `lastActivityAt`,覆盖任何工具交互**(poll/send/answer/interrupt),不只 poll——否则只 send 密集 steer 的活跃 driver 会落 tier-2 被误砍。
- **NEW-ISSUE A:伴随 interrupt 的 `stale` 解释性 push 由 `_staleInterruptedFlag` 门控**,不受 `_staleNotifiedFlag` 抑制,升级时 reason 才不被吞。
- 四档实现为 **if/else-if 优先级链**(gate 档最先)。
- **C1:turn-stalled 判据只认 `turnStartedAt!=null`,绝不掺 `isRunning`**(`isRunning` 急切置位,`now-null` 会恒超阈值误报)。
- **C3:`_staleInterruptedFlag` 只在 interrupt 真成功后置**;失败 `logger.warn` 不置、下 tick 重试——单次失败绝不永久缴械看门狗。
- **S2:看门狗 interrupt 用 `Promise.race` 2s 超时**,防死连接微任务窗口内对死 transport 发 RPC 永挂。

## 落点 / 改动

- `codex-broker/src/mcp/handle.mjs`:`lastActivityAt`/`_touch()`(poll/send/answer/interrupt 入口调)、`turnStartedAt`(观察 TURN_STARTED/COMPLETED)、三去抖 flag、`rejectOpenGates()`、`watchdogTick()`、`_watchdogInterrupt()`/`_interruptWithTimeout()`。
- `codex-broker/src/mcp/manager.mjs`:env 常量(`CODEX_STALE_HANDLE_MS`/`CODEX_TURN_STALLED_MS`/`CODEX_WATCHDOG_INTERVAL_MS`/`CODEX_AUTH_TTL_MS`)、`_watchdogTick`(connectionDead 早退)、`_startWatchdog`(新建连接分支、`??=` 幂等、`unref`)/`_stopWatchdog`(teardown/_resetDead)、`makeAuthCheck` 工厂(成功 TTL 缓存 + ENOENT 分支,导出供测试)。
- `codex-broker/src/mcp/tools.mjs`:`formatEvent` 增 `stale`/`turn-stalled`。
- `plugins/codex-subagent/.claude-plugin/plugin.json`:userConfig 增 `STALE_HANDLE_MS`/`TURN_STALLED_MS`;`.mcp.json`:env 增对应两项(interval、auth TTL 保持内部默认)。

## 测试(codex-broker/scenarios,$0 fake transport,注入可控时钟)

- `mcp-handle-contract.mjs` W1-W8:gate-stale reject+interrupt+`stale:gate`;runaway interrupt+`stale:runaway`;unpolled-short 只通知不 interrupt;**D 回归锁**(send 刷新 liveness→不砍);**C1 回归锁**(send-only turnStartedAt=null→不误报 turn-stalled);attended-long→turn-stalled;**A 回归锁**(升级仍出 reason=runaway);**C3 回归锁**(失败 interrupt 不置 flag、下 tick 重试)。
- `mcp-tools-contract.mjs`:auth TTL 命中不 spawn / 过期再 spawn / ENOENT 报 PATH 错 / 失败不缓存;`_watchdogTick` 在 connectionDead 不触碰 handle。

## Verification / 验证(全绿)

```bash
cd plugins/codex-subagent && bun scripts/sync-core.mjs && bun test-selfcheck.mjs   # drift-guard + boot + sweep
cd claude-remote-3rd/codex-broker && bun scenarios/mcp-handle-contract.mjs && bun scenarios/mcp-tools-contract.mjs
# 回归:steer/compact/connection-death/pool/mcp-server-smoke 均 PASS
```

## 复审闭环(两轮)

- 第一轮对抗复审(agent):C1/C2/C3/S2/S3/S4 采纳,S1 细化为四档显式决策。
- 第二轮闭环复审(实测两处关键假设):C1/C2/C3/S1(方向)/S2/S3/S4 全 AGREED;新增 NEW-ISSUE D(liveness 须扩为 `lastActivityAt`)、A(reason 门控)、else-if 顺序——已并入,复审确认无需再复审、exec 带回归锁自证。三条新增回归锁(W4/W5/W7 + C3 的 W8)已落地并绿。
