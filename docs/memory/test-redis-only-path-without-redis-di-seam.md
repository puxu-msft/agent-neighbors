---
name: test-redis-only-path-without-redis-di-seam
description: How to unit-verify a redis-only code branch when no redis is available — inject a fake pump via a DI seam while keeping redisOn() genuinely true
metadata: 
  node_type: memory
  type: reference
  originSessionId: 27803ed8-261b-4c3c-adc3-a0ba42261fc0
---

在 managed-agents-api 里,有些代码分支**只在 redis 模式下活**(如 `sinkFor` 的 `if (terminal || !redisOn())` 会**抑制** redis 模式下的本地 fanout,交付全靠 pump 的 `drain`)。本地无 redis 时这些分支被 skip,fix 容易「测不到」而假绿。

**可复用手法(S4 ADV-1 fix 实证):** 给生产工厂加一个 DI seam —— `(opts.makePump ?? makeReplicaPump)`,只有测试注入、默认 `makeReplicaPump` 字节不变。测试里设 `redisEnabled:true`(于是 `redisOn()` **真为 true**、redis 分支的本地-fanout 抑制**真的生效**),再注入一个 store-backed 的 fake pump 忠实模拟 Stream→subscriber 交付。这样 fake pump 成为**唯一**交付通道 —— 正是那条 redis-only 场景,且能**判别** fix(没接 `pump.watch` → 无 cursor → 无交付 → 超时;接了 → `echo:<nonce>` 返回)。

**边界:** 它证的是**接线**(watch/unwatch/cursor 协调),**不证** RESP3 XADD/XRANGE/pub-sub 的真 wire 保真 —— 那仍需一次 redis-up 跑(对 SSE 与 send_and_wait 一并覆盖,是 ADR-038 的 standing follow-up)。真机 redis pub/sub 是 fire-and-forget,丢一个 wake PUBLISH 只有 `pump.watch` 播下的 cursor + 轮询兜底能自愈 —— 故订阅方(SSE handler 与 `awaitIdleText`)都必须 `watch`。参见 [[verifying-authoritative-claims]](绿不自证:确认检查真跑到 redis-only 分支)。

小坑:fake-pump 测试若设 `redisEnabled:true` 但无真 redis,会吃满 best-effort 的 2000ms 连接超时(日志噪声、无害);一个 no-op redis stub 可静音。
