# Decision record — codex-broker live connection-death handling
# 决策记录 —— codex-broker 活体连接死亡处理

**Date:** 2026-07-04 · **Status:** Accepted · **Relates to:** [`2026-07-04-codex-broker-pooling.md`](2026-07-04-codex-broker-pooling.md) ADR-028 (the single-connection tradeoff + crash-resume this completes) and [`2026-07-04-codex-broker-ma-backend.md`](2026-07-04-codex-broker-ma-backend.md) ADR-029 (the MA-side C2 death handler this mirrors for the standalone daemon). · **Convention:** bilingual, English paragraph first.

This record captures the standalone `codex-broker` daemon's reaction when the shared `codex app-server` client dies **mid-run** (not on restart). ADR-028 framed a connection death as "an accepted tradeoff, mitigated by resume" — but that only covered **boot**-resume. The live daemon had no death handler at all: after a mid-run death every thread is dead, yet the daemon kept `beat()`-ing (falsely advertising liveness to peers) and `poll()`-ing (accepting messages it can no longer serve). The MA backend path (ADR-029) already observed `exitPromise`; the standalone daemon did not. This closes that gap.

本记录沉淀独立 `codex-broker` daemon 在共享 `codex app-server` 客户端**运行中途**死亡（非重启）时的反应。ADR-028 把连接死亡定为「接受的取舍、由 resume 兜底」——但那只覆盖 **boot**-resume。活 daemon 根本没有死亡处理器：mid-run 死亡后全 thread 已死，daemon 却继续 `beat()`（向同伴谎报存活）与 `poll()`（收它已服务不了的消息）。MA 后端路径（ADR-029）早已观测 `exitPromise`；独立 daemon 没有。本记录补上。

---

### ADR-032 — subscribe exitPromise; clean-exit by default, in-process reconnect opt-in
### ADR-032 —— 订阅 exitPromise；默认 clean-exit、进程内 reconnect opt-in

**Statement.** `broker.start()` arms `_watchConnectionDeath()`, a one-shot subscription to `connection.client.exitPromise` (which resolves with `exitError` set on child death). On death `_onConnectionDeath` **stops beat/poll/sweep immediately** (killing the false-liveness + false-acceptance), then branches: **clean-exit** (default) closes the connection — keeping the thread rows so a supervisor restart boot-resumes them — and calls `onFatal` (default `process.exit(1)`); **reconnect** (opt-in `reconnect:true`) rebuilds the connection + relationships in-process. A stale guard (`this.stopped || this._reconnecting || connection.client !== deadClient`) makes the handler idempotent, and `shutdown()` sets `this.stopped = true` before `connection.close()`, so the `close()`-induced `exitPromise` resolution cannot re-fire the handler.

**主张。** `broker.start()` 装 `_watchConnectionDeath()`——对 `connection.client.exitPromise` 的一次性订阅（子进程死亡时 resolve、`exitError` 已设）。死亡时 `_onConnectionDeath` **立即停 beat/poll/sweep**（杀掉假存活 + 假接收），然后分支：**clean-exit**（默认）关连接——保留 thread 行使 supervisor 重启时 boot-resume——并调 `onFatal`（默认 `process.exit(1)`）；**reconnect**（opt-in `reconnect:true`）进程内重建连接 + relationship。stale 守卫（`this.stopped || this._reconnecting || connection.client !== deadClient`）使处理器幂等，且 `shutdown()` 在 `connection.close()` 前设 `this.stopped = true`，故 `close()` 诱发的 `exitPromise` resolve 不会重触处理器。

**Why clean-exit as the default.** It mirrors the MA C2 handler's fail-fast semantics (ADR-029: on death, tear down live sessions + close so later calls fail fast), keeping the two backends consistent; it is minimal and low-risk in a shared worktree; and it is exactly what ADR-028's "mitigated by resume" means — a supervised restart runs `reconcileOnBoot` / single-row resume and re-attaches every thread with context intact. The honest caveat: `bin.mjs` runs **no supervisor** (it just `installLifecycle` + runs), so clean-exit stops the service until an operator/systemd/pm2 restarts it — which is precisely why reconnect is offered as an opt-in, wired as the CLI flags `--reconnect` / `--max-reconnect-attempts` (forwarded to the broker deps).

**为何 clean-exit 作默认。** 它镜像 MA C2 handler 的 fail-fast 语义（ADR-029：死亡时拆 live session + 关连接使后续调用 fail-fast），保两后端一致；在共享树里最小、低风险；且它正是 ADR-028「由 resume 兜底」之意——受监督的重启跑 `reconcileOnBoot` / 单行 resume、re-attach 每个 thread、上下文完整。诚实告诫：`bin.mjs` **无 supervisor**（只 `installLifecycle` + 跑），故 clean-exit 会停服务直到人工/systemd/pm2 重启——这正是提供 reconnect opt-in 的原因，经 CLI flag `--reconnect` / `--max-reconnect-attempts` 转发到 broker deps。

**Reconnect as a strict superset of the boot path.** `_reconnect` (bounded retry + backoff; on exhaustion → clean-exit) tears down the old relationship, spawns a fresh connection **via the injectable `this._connect` factory** (NOT `connectCodex` directly — this keeps the $0 test possible), and rebuilds relationships from the durable store: **peer** re-runs `_startPeer` (`reconcileOnBoot` → `PeerRelationship({resumed})`); **subagent** resumes its own row and re-seeds the parent binding **captured from the OLD relationship before close** (`parentAlias`/`parentId` live on the relationship, never on the broker), then re-runs `setName` (a name may not survive resume). Because it reuses `reconcileOnBoot`/`resumeThread`, it inherits their sequential-resume, drop-on-fail, timeout-bounded robustness. The only genuinely new code is the subagent parent re-seed.

**reconnect 是 boot 路径的严格超集。** `_reconnect`（有限重试 + backoff；耗尽 → clean-exit）拆旧 relationship、**经可注入 `this._connect` 工厂**（**非**直接 `connectCodex`——保 $0 测试可行）新起连接、从持久 store 重建 relationship：**peer** 重跑 `_startPeer`（`reconcileOnBoot` → `PeerRelationship({resumed})`）；**subagent** resume 自己的行、回种**关闭前从旧 relationship 捕获**的父绑定（`parentAlias`/`parentId` 活在 relationship 上、绝不在 broker 上），再重跑 `setName`（名字可能不跨 resume 存活）。因复用 `reconcileOnBoot`/`resumeThread`，继承其顺序 resume、失败即弃、超时兜底的鲁棒性。唯一真正的新代码是 subagent 父绑定回种。

**Consequences.** No `transport.mjs` edit — the handler only READS the already-public `connection.client.exitPromise`/`exitError`. `_startDriveLoops`/`_stopDriveLoops` were extracted (reused by start/reconnect/shutdown). Deferred injects (ADR-031) that were held on the bus (not acked) survive a death untouched — they redeliver against the reconnected/resumed thread, which is why the ADR-031 "defer via bus, not in-memory" decision matters here. Tier-14 `connection-death` ($0): clean-exit stops beat/poll + fires onFatal + preserves the row; reconnect resumes the persisted thread on a fresh client + preserves the subagent parent binding + resumes beat.

**后果.** 无 `transport.mjs` 改动——处理器只**读**已公开的 `connection.client.exitPromise`/`exitError`。抽出 `_startDriveLoops`/`_stopDriveLoops`（start/reconnect/shutdown 复用）。留在 bus 上（未 ack）的延后 inject（ADR-031）无损扛过死亡——它们对 reconnect/resume 后的 thread 重投，这正是 ADR-031「经 bus 延后、非内存」决策在此的意义。Tier-14 `connection-death`（$0）：clean-exit 停 beat/poll + 触 onFatal + 保留行；reconnect 在新 client 上 resume 持久 thread + 保留 subagent 父绑定 + 恢复 beat。

---

### Ratified 2026-07-04 — keep daemon reconnect OPT-IN; do not flip it to default (contrast: MA auto-restart IS default, ADR-033)

**Question raised.** When MA gained an always-on auto-restart of its shared connection (ADR-033), the symmetric question surfaced for the standalone daemon: should `--reconnect` become the default (auto-restart in-process) instead of clean-exit? User-ratified answer: **no — the daemon keeps reconnect opt-in, clean-exit default.** The two sites are deliberately asymmetric, and that asymmetry is the decision, not an oversight.

**Why the daemon must NOT default to reconnect.**
1. **Right default depends on the deployment, which a library can't assume.** Under a real supervisor (systemd/pm2/k8s), clean-exit + non-zero `process.exit(1)` is a *health signal* the supervisor consumes to restart with fresh boot-resume; defaulting to in-process reconnect would run a second recovery path *alongside* the supervisor's, making recovery two overlapping mechanisms that are harder to reason about. Under no supervisor (`bin.mjs` bare), reconnect is what you want — but that is the operator's knowledge to express via `--reconnect`, not the library's to guess.
2. **Default reconnect masks a persistently-broken app-server.** A crash-looping child (bad version, expired auth, OOM) under a silent default reconnect becomes a quiet crash-loop-reconnect that swallows a signal that *should* be loud; clean-exit surfaces it. (Reconnect's own `maxReconnectAttempts` bounds the loop, but the point is it should be an explicit opt-in, not the silent default.)
3. **Backend-consistency is a weak argument here, and cuts the other way.** One might argue "MA auto-restarts, so the daemon should too, for symmetry." But the two are legitimately different: **MA is a long-lived single-process service that is itself the supervisor boundary** — nothing external will restart its in-proc backend, so auto-restart is a net-positive with no signal-masking downside (it only re-enables NEW sessions; in-flight codex sessions can't resume anyway, ADR-033). **The daemon is a supervisable process** whose correct death posture depends on whether a supervisor exists. Same primitive (`exitPromise` subscription), opposite correct default, because the ownership context differs.

**Consequences.** No code change — this ratifies the shipped posture (`this.reconnect = deps.reconnect ?? false`, CLI `--reconnect`). The asymmetry with ADR-033 (MA auto-restart on by default) is intentional and documented on both sides. If a future single-binary daemon deployment without any supervisor becomes the common case, revisit — but flip via an explicit default change with its own record, not silently.

### 2026-07-04 拍板 —— daemon reconnect 保持 OPT-IN、不改默认（对照：MA auto-restart 默认开，ADR-033）

**触发的问题。** MA 为其共享连接加了常开的 auto-restart（ADR-033）后，独立 daemon 冒出对称问题：`--reconnect` 是否该改为默认（进程内 auto-restart）而非 clean-exit？用户拍板答案：**不——daemon 保持 reconnect opt-in、clean-exit 默认。** 两处刻意不对称，这个不对称本身就是决策、不是疏漏。

**为何 daemon 不该默认 reconnect。**
1. **正确默认取决于部署，而库无法假设。** 有真 supervisor（systemd/pm2/k8s）时，clean-exit + 非零 `process.exit(1)` 是 supervisor 消费的*健康信号*、据此以全新 boot-resume 重启；默认进程内 reconnect 会在 supervisor 的恢复路径*之外*再跑一条，使恢复变成两条重叠机制、更难推理。无 supervisor（`bin.mjs` 裸跑）时 reconnect 才是你要的——但那是运维经 `--reconnect` 表达的知识、不是库该猜的。
2. **默认 reconnect 会掩盖持续损坏的 app-server。** crash-loop 的子进程（坏版本、认证过期、OOM）在静默默认 reconnect 下变成安静的 crash-loop-reconnect、吞掉本该*大声*的信号；clean-exit 让它暴露。（reconnect 自带的 `maxReconnectAttempts` 会封住循环，但要点是它该是显式 opt-in、而非静默默认。）
3. **「后端一致性」在此是弱论据、且反向成立。** 有人会说「MA auto-restart，故 daemon 也该、为对称」。但两者本就不同：**MA 是长驻单进程服务、自身即 supervisor 边界**——没有外部会重启它的 in-proc 后端，故 auto-restart 是无信号掩盖副作用的净收益（它只重新启用**新** session；在途 codex session 本就无法 resume，ADR-033）。**daemon 是可被监督的进程**、其正确死亡姿态取决于有无 supervisor。同一原语（`exitPromise` 订阅）、相反的正确默认，因为所有权语境不同。

**后果。** 无代码改动——本条拍板已交付的姿态（`this.reconnect = deps.reconnect ?? false`、CLI `--reconnect`）。与 ADR-033（MA auto-restart 默认开）的不对称是刻意的、两侧都已文档化。若未来「无任何 supervisor 的单二进制 daemon 部署」成为常态，再议——但要经带独立记录的显式默认变更来翻转、不静默。
