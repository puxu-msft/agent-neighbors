---
name: bun-test-skip-idiom-not-node-test
description: "bun:test 用 test.skip / test.skipIf,不认 node:test 的 test(name,{skip},fn) 选项对象;从 intercom 抄 skip 写法会静默失效"
metadata:
  node_type: memory
  type: project
---

**claude-remote-3rd 的测试跑在 bun:test,skip 写法与姊妹 intercom 的 node:test 不同,抄错会静默失效(2026-07-03)。** intercom 的 Redis 契约测试用 `node:test` 的 skip-if-unavailable 惯用法:`test(name, { skip: reason }, fn)`——第二参是选项对象。**把这套照搬进本仓库的 `*.test.mjs`(bun:test)会静默无效**:bun:test 的 `test(label, fn, options?)` 里 options 只认 `timeout`/`retry`/`repeats`,**不认 `{ skip }`**,于是那个「选项对象」被当参数忽略、测试照跑。

**危险在于它被「依赖可用时」掩盖。** 我给 redis work-queue 后端写 skip-if-unavailable(Redis 不可达就跳过,保 CI 无 Redis 时绿),探针 `try { await getRedisClient() } catch { redisUp=false }` 正确,但 skip 包装 `const t=(n,f)=>test(n,{skip},f)` 是 node:test 写法。**Redis 起着时**测试全跑全绿(假象);**Redis 停掉**(= CI 默认)时 8 fail + 3 errors、30s 连接重试——CI 本会红。

**bun:test 的正确 skip:** `const t = redisUp ? test : test.skip`(或 `test.skipIf(!redisUp)`)。`test.skip(name, fn)` 注册一个跳过的用例。判据:**改完必须在依赖_不可用_时实跑一遍**(`redis-cli shutdown` 后 `bun test`),确认是 `N skip / 0 fail` 而非 fail——「依赖可用时绿」不证明 skip 生效。参见 [[third-party-scope-comms-vs-model-channel]] 提到的 intercom 姊妹项目(它是 node:test,惯用法不可跨仓照抄)。
