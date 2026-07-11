---
name: bun-native-redis-client
description: Bun 内置 Bun.RedisClient 加载 0ms vs node-redis npm 包 ~78-160ms → 短命进程（钩子高频）启动大杠杆（每进程 ~96ms→~1ms）；唯一拦路是 Bun pub/sub 无模式订阅 pSubscribe（需者用 @redis/client）；RESP3-vs-RESP2 返回形状须以 node-redis 为 oracle 逐一归一（EXISTS 是数字别过度归一）；无现成 shim、薄 shim 自写
metadata:
  node_type: memory
  type: reference
---

为「intercom 启动速度优化」实证的 Bun 内置 Redis 客户端事实（均独立 oracle 验过、合入 main：`1e4f694`/`7b0cbc1`，权威说明在 ARCHITECTURE §5 + CHANGELOG「启动优化：Redis 客户端命令路径 Bun-native」；spike 记录在 `exp/bun-native-redis/`）：

- **启动成本的真凶是「加载 redis 客户端包」、不是 connect**：实测每钩子进程 ~150–200ms 里 ~78–160ms 纯粹是加载 npm 包（`redis` umbrella 还 eager-require 了 bloom/graph/json/search/time-series 五个无用子模块），真正的 connect+probe 只 ~18ms。**Bun 内置 `Bun.RedisClient`（`import { RedisClient } from 'bun'`）加载 0ms**（runtime 内建、原生 Zig），connect+首命令 ~0.6ms → 每进程 redis 成本 **~96ms→~1ms**，`on-post-tool-use` 端到端 ~150–200ms→~40ms。**对短命高频进程（CLI 钩子、每次工具调用都 spawn 的 PostToolUse），包加载成本压倒一切**，这是最大启动杠杆。

- **唯一拦路：Bun pub/sub 不支持模式订阅 `pSubscribe`**（官方文档只列 exact `subscribe(channel, cb)`；prototype 上的 `psubscribe` 收变长字符串模式、不收回调 → 调用即抛）。exact `subscribe(channel, cb)` 受支持、签名同 node-redis、投递 `(message, channel)`、**收得到 keyspace 通知**。故凡需模式订阅的连接（本项目 pump 的 `room:*:z`）必须用 `@redis/client`。**但这只影响 server 侧长寿命 pump（一次性加载），高频钩子纯命令、零 pub/sub → bun 上永不加载 redis 包**——迁移的全部 win 在钩子，pSubscribe 缺口不挡它。

- **RESP3(Bun)-vs-RESP2(node-redis v4) 返回形状须 shim 逐一归一，以 node-redis 为独立 oracle**（self-consistent 不算——全套 contract 测试在 bun 上**实际跑在 shim 上**＝对 `@redis/client` 的全量忠实性 oracle，外加逐命令差分 harness）。已识别的差异：`SISMEMBER/HEXISTS/HSETNX/EXPIRE` → Bun/node-redis 都 bool；**`EXISTS` → node-redis v4 返数字（计数）、别过度归一成 bool**（差点栽这——Bun 对 EXISTS 特殊处理成 bool，须转回数字对齐）；`zRangeWithScores` → Bun `[[m,s]]` 成对、node-redis `[{value,score}]`；`hGetAll`→对象、`sMembers`→数组（天然一致）；`time()` → node-redis 返 Date（带 `.microseconds`）。

- **无现成可复用 shim**（npm/GitHub 调研：`bun-redis` 是 2022 空壳占位、其余命中全是普通 socket 客户端，**任何 npm 包都有加载成本、得不到 0ms**——只有内置客户端给 0ms）。故薄 shim 自写是唯一路径，面很小（~25 方法 + 数处形状归一）。**写成零项目内部依赖（只 `import 'bun'`）的 vendored 子目录 `lib/bun-redis-compat/` + 预埋 package.json/README**，便于将来 `cp` 出去抽成独立可发布包（当前非 npm workspace，相对 import，符合插件「拷贝即跑、零安装」模型）。

- **`createRequire(import.meta.url)('./x.mjs')` 在 bun+node 都能 sync require 无 top-level-await 的 ESM**（spike 验过，Node 22+ 支持 require(esm)）——是「同步拿 ESM 模块」的逃生门；但本迁移最终走全 async（`getKeyspaceSubscriber` 用 `await import('@redis/client')`），避免同步替身（见 [[prefer-async-await]]：有 async 路就别用 sync createRequire）。

教训：**优化短命进程启动，先 profile「包加载 vs 真 I/O」——加载常是真凶**；运行时自带的内置客户端（Bun.RedisClient/Bun.sql 等）对此是数量级杠杆，但要用薄 shim 把它伪装成既有 API（node-redis）以零改适配器，且 RESP3 形状差异须以参考实现为 oracle 逐一核对、别自洽自证。
