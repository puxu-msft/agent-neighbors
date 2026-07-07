---
name: codex-billed-e2e
description: 当你在 codex-broker/codex-subagent 写或跑驱动真实 codex 的 billed E2E(McpCodexManager、codex_* 工具、scenarios/e2e-mcp-*),或这类脚本出现「助手回复为空」「看似挂起/超时」时使用。好代码常因 harness 抽干/超时写法不对而显得像坏产品。
---

# codex-billed-e2e —— 驱动真实 codex 的 billed E2E 纪律

驱动真实 codex app-server 跑端到端(McpCodexManager 的 `start/send/delegate/resume/poll/answer/stop`)时,harness 有两个**非直觉**的坑,会让完全正确的产品代码呈现「空回复」或「挂起」的假失败。本 skill 是正确写法的配方 + 判据。

## 何时用

- 新写/改 `scenarios/e2e-mcp-*.mjs`(或任何直驱 `McpCodexManager` 跑真实 codex turn 的脚本)。
- 已有 billed E2E 报「reply 为空 / marker 缺失」或整脚本超时挂起,但 $0 fake-transport 契约测试却全绿。
- 想区分「这是产品 bug」还是「这是我 harness 写错了」。

## 配方(每条都必须做)

1. **turn 完成后再 drain 一次。** 基于 poll 的抽干循环里,一见 `turn-completed` 就退出会**漏掉同批/紧随的终帖 `message`** → 回复为空的假失败。正确:标记 done 后**再 poll 一轮**收尾,再退出。(codex 常把 message 与 turn-completed 放同批或紧邻。)
2. **每个会发 RPC 的调用套 `withTimeout`。** `transport.request` 对 `turn/start`/`turn/steer` **没有 per-turn 超时**(只有 initialize/resume 有界)。一个 wedged 的 turn/start(如对状态异常的 resumed 线程 send)会**永挂**、拖垮整脚本。给 `mgr.send/resume/start` 套 race 超时,让 hang 变成**干净的失败断言**(`✗ post-resume send returned (no wedge)`)而非无限等待。
3. **打 event-kind 日志。** 每个 turn 打印见到的 `kinds`(`turn-started,message,token-usage,turn-completed`)。没有它,空回复无从判断是「没收到 message」还是「没 drain 到」。
4. **门控计费 + $0 默认。** 顶部 `if (process.env.CODEX_BROKER_E2E_BILL !== "1") { 打印怎么跑; exit 0 }`——selfcheck 保持 $0,只有显式 flag 才花钱。
5. **自动过 gate 让 turn 推进。** 抽干时见 `requires-action` 就 `mgr.answer(handle, gate_id, "approve")`(或按测试意图 decline),否则 turn 卡在 gate 上直到超时。
6. **`finally` 里 teardown + poll 要节流 + codex login 前置。** `finally { await mgr.teardown(); }` 回收 billed app-server 子进程——**漏了 = 孤儿计费进程**;poll 循环每轮 `await sleep(~400ms)` 免 busy-spin;跑前确认 `codex login`(否则撞 initialize 的 30s 超时)。

## 判据:产品 bug vs harness bug(先怀疑 harness)

$0 契约测试(fake transport)全绿 + billed E2E 空/挂 → **几乎总是 harness 坑**,不是产品:
- 空回复:多半是没「完成后再 drain」——先补配方 1 再下结论。
- 挂起:多半是没套超时——先补配方 2,让它变成有界的失败,再看**是哪一步**真 wedged。
- 只有把 harness 加固到「有界 + 会 drain + 有日志」后仍失败,才是产品/真 codex 语义问题(那才值得记 follow-up / 加 billed probe)。

> 战例:§5 首版 harness 因缺配方 1 报「reply: """」、因缺配方 2 在 resume 段超时挂起;加固后同一产品代码 **E2E-FACES: PASS**(identity/delegate/resume 全绿)。空与挂都是 harness 的,不是产品的。

## 参考实现

`claude-remote-3rd/codex-broker/scenarios/e2e-mcp-faces.mjs` 是这套配方的成品(gated、`withTimeout`、drain-after-completion、event-kind 日志)——照它抄,别重造。跑:`CODEX_BROKER_E2E_BILL=1 bun scenarios/e2e-mcp-faces.mjs`。

$0 fake-transport 契约测试的判据纪律(独立 oracle、不 byte-pin)另见 [[intercom-test-discipline]] 的通用原则。
