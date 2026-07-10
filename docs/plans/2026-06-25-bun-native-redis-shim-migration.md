# 全面化:Bun-native Redis 迁移(可发布的独立 shim 模块)

## Context

启动速度分析(本会话)定位:每个钩子进程最大成本是加载 redis 客户端包。已落地的 Phase 1(`redis` umbrella → `@redis/client`,commit `331a208`)把它从 ~96ms 降到 ~96ms 里省了 ~35ms;**剩余 ~78ms 包加载仍是每钩子最大单项**。可行性 spike(`exp/bun-native-redis/`,commit `390f549`/`c4c82c8`)证明:用 Bun **内置** Redis 客户端(`Bun.RedisClient`,加载 0ms、connect+首命令 ~0.6ms)可把每进程 redis 成本压到 **~1ms**——差分 harness 对 node-redis oracle **18/18 等价**,RESP3-vs-RESP2 仅 2 处形状需归一;高频钩子**零 pub/sub 依赖**故全部 win 无拦路;唯一限制是 Bun pub/sub 无模式订阅 `pSubscribe`(仅服务器 pump 用)。npm/GitHub 调研无现成 shim 可复用(`exp` FINDINGS §五)。

**目标产出**:把命令路径迁到 Bun-native(钩子每进程 ~96ms→~1ms,PostToolUse 估 ~130ms→~50–60ms),实现核心是一个**自包含、零项目内部依赖、面向未来抽包/单独发布**的 node-redis 兼容 shim over `Bun.RedisClient`。

## 用户硬约束

- **shim 写成独立模块**:零 intercom 内部依赖(不 import config/paths/messages 等),只用 `bun` 内建;自带 README + package.json 形态 + 自有测试;**目标是未来 `cp` 出去即成独立可发布包**。故它必须是「通用的 node-redis-over-Bun 兼容层」,而非 intercom 专用代码。
- JS 尽量 async/await(见 `[[prefer-async-await]]`)。

## 一、独立 shim 模块(核心交付)

新建自包含目录 **`plugins/intercom/lib/bun-redis-compat/`**(落在 plugin root 内,满足「marketplace cache 整拷即自包含」;用 `bun` 内建,等同 `node:` 内建地位,符合 lib 零第三方契约):

```
lib/bun-redis-compat/
├── index.mjs        # export { createClient } —— node-redis 兼容 createClient over Bun.RedisClient
├── README.md        # 是什么 / API 覆盖 / Bun pub/sub 限制 / 抽包发布意图 / 用法
└── package.json     # name/version/type:module/exports/engines.bun —— 抽出即包(当前不安装,仅声明身份)
```

**接口契约**(覆盖全仓实际用到的 ~24 个方法,见 spike 已验雏形 `exp/bun-native-redis/scripts/shim.mjs`):
- `createClient({ url, socket: { connectTimeout, reconnectStrategy } })` → 映射到 `new RedisClient(url, { connectionTimeout, autoReconnect, maxRetries })`;`reconnectStrategy` 语义用 Bun 的 `maxRetries`/`autoReconnect` 近似(Bun 自带指数回退,见其文档)。
- 命令:`eval({keys,arguments})`、`scanIterator({MATCH,COUNT})`、`get/set/del/exists/flushDb/configSet`、`sAdd/sRem/sMembers/sIsMember/sCard`、`hGet/hSet/hSetNX/hGetAll/hmGet/hDel/hExists`、`zRangeByScore/zRangeWithScores`——全部经 `Bun.RedisClient` 原生方法或 `send(cmd,args)`(EVAL/scanIterator)。
- **RESP3→node-redis 形状归一**(spike 已识别;须补全所有布尔/集合类):`hSetNX`/`exists`/`hExists`/`sIsMember` → `1/0`/RESP3-bool 统一成 `true/false`;`zRangeWithScores` `[[m,s]]` → `[{value,score}]`;`hGetAll`/`sMembers` 已天然一致。
- 生命周期:`connect()`(首命令触发,返回 self)、`quit()`(=`close()`)、`on('error',…)`(no-op,Bun 内部处理)。
- pub/sub:`subscribe(channel, cb)`(Bun 受支持、签名同 node-redis、投递 `(message,channel)`、收 keyspace)、`unsubscribe()`、`duplicate()`(返回新 shim 客户端)。**`pSubscribe` 不实现 / 调用即抛清晰错误**——Bun pub/sub 不支持模式订阅(文档化为已知限制,与 Bun 自身一致)。

**自有测试**:把 spike 的差分 harness 升级为正式用例 `tests/bun-redis-compat.test.mjs`——对 node-redis oracle 逐命令断言等价(独立 oracle,非自洽),覆盖全部 ~24 方法 + 所有 RESP3 形状归一点 + exact subscribe 投递。

## 二、conn.mjs 运行时选择 + pub/sub 策略

- **命令客户端**(`getRedisClient()`,`lib/storage/redis/conn.mjs`):bun → `bun-redis-compat` 的 `createClient`;node → `@redis/client`(保留作兼容兜底)。`@redis/client` 仍留依赖(node 路径 + 下方 pSubscribe)。所有适配器经此取客户端 → **钩子(纯命令、零 pub/sub)自动得 Bun-native**,不加载任何 redis 包。
- **pSubscribe 缺口**(全仓唯一一处 `pSubscribe` 在 `mcp/channel-server.impl.mjs:95` 的 pump,服务器侧、长寿命):新增 conn 助手 `getKeyspaceSubscriber({ patterns })`——`patterns:true`(pump)→ 始终返回 **`@redis/client`** 连接(支持 `pSubscribe`,server 启动一次性加载 ~78ms,长寿命可忽略);`patterns:false`(`watch.mjs` 仅 exact)→ bun 用 shim 子连接(exact 工作)、node 用 `@redis/client`。pump 与 watch 把 `base.duplicate()` 换成此助手(**pump 是唯一需改 crimson-bear 活跃文件处,见协调门**)。
- 结果:钩子 ~1ms(纯 Bun);MCP server 命令走 Bun-native、pub/sub 走 `@redis/client`(一次性)。

## 三、双 runtime 契约验证(忠实性 oracle)

shim 的语义忠实**不靠自洽**,靠对 node-redis 的独立 oracle:
- `bun test tests/`(默认)→ `getRedisClient` 返回 shim → **全套 contract 测试(`tests/contract/redis-*.test.mjs` 等)实际跑在 shim 上**,即全量 oracle 校验。
- `npm run test:node` → 跑在 `@redis/client` 上,守 node 兜底路径。
- 二者皆绿 = shim 与 node-redis 在全仓真实用法下等价。CI 双矩阵已有(`test-bun` + `test-node`)。
- 新增 `tests/bun-redis-compat.test.mjs` 做命令级差分(shim vs `@redis/client` 直接对比),把 spike 的 18/18 升级为正式回归。

## 四、分期(每期落绿即提交,fine-grained pathspec)

1. **shim 模块 + 自有测试**(纯新增 `lib/bun-redis-compat/` + `tests/bun-redis-compat.test.mjs`,零触碰现有文件)→ 差分全绿。
2. **conn.mjs 接 shim**(命令路径 bun→shim;`getKeyspaceSubscriber` 助手)→ 全套 contract 测试 bun 双跑绿。
3. **pump/watch 切助手**(pSubscribe 缺口收口)→ 协调 crimson-bear 后改 `channel-server.impl.mjs` 一处 + `watch.mjs`。
4. **端到端实测**:重测钩子端到端进程耗时(目标 PostToolUse ~50–60ms)、真机 `send`→投递、`list`/pump 推送正常。
5. **活文档**:回写 `docs/ARCHITECTURE.md` §3/§14(依赖范式:bun→Bun-native、node→@redis/client、pub/sub 策略)。

## 五、协调门 / 不做

- **协调门**:`mcp/channel-server.impl.mjs`(pump)、storage 适配器是 **crimson-bear 正在重写**的活跃区。第 1–2 期(shim + conn.mjs)与其零重叠、可先做;**第 3 期(改 pump)须等其重设计落地或显式协调**,宜在 worktree 做。开工前 `list`/broadcast 预告。
- **不做**:不动 MCP server bootstrap/SDK 加载;不把 shim 做成 intercom 专用(必须通用可抽);v1 不追求在 bun 上彻底删除 `@redis/client`(pSubscribe 仍需它;「pump 改 per-room exact subscribe 以彻底去依赖」留作后续)。

## 六、验证

1. `cd plugins/intercom && npm test`(bun)+ `npm run test:node` 双绿——含全套 contract(= shim 忠实性 oracle)+ 新 `bun-redis-compat.test.mjs`。
2. 端到端:profiling 重测 on-post-tool-use/on-session-start 进程耗时降到目标区间;真机触发 `send`→收件钩子投递、`list`/`query`/pump 推送(keyspace 订阅)正常。
3. shim 独立性自检:`grep` 确认 `lib/bun-redis-compat/` 无任何 `../`(项目内部)import,只 `from 'bun'`——抽包即走。
4. 独立对抗复审(`[[review-on-completion]]`):shim 语义忠实 + pSubscribe 收口正确性 + RESP3 归一完整性。
5. 协调闭环 + 每阶段 conventional commit;暂存集 `git diff --cached --name-status` 验纯净。
