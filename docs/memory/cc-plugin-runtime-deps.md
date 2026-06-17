---
name: cc-plugin-runtime-deps
description: CC 插件运行时依赖加载的几条非显然事实(裸 ESM import 不走 NODE_PATH 且 bun 连 createRequire.resolve 也不认→改锚定 PLUGIN_DATA、CLAUDE_PLUGIN_DATA 到达钩子且按插件共享、MCP 与 SessionStart 并发、${user_config.RUNTIME} 可选运行时、bun test 兼容 node:test);均经独立 oracle/真机实证
metadata: 
  node_type: memory
  type: reference
  originSessionId: 659585d3-80ac-4454-8e9d-84b63be55fea
---

为「marketplace 插件运行时装第三方依赖」(neighbors C′ 改造)实证的 CC/Node 事实,均独立 oracle 验过(非文档假设——v1 就栽在凭文档假设 CC 行为):

- **裸 ESM `import 'pkg'` 不走 `NODE_PATH`**(实测 `ERR_MODULE_NOT_FOUND`)。`NODE_PATH`/`module.globalPaths` 仅对 **CJS `require`** 生效。纯 ESM 插件要在运行时解析「装在别处(如 `${CLAUDE_PLUGIN_DATA}/node_modules`)的依赖」,须用 `createRequire(import.meta.url).resolve(spec)`(走 NODE_PATH,**且对进程启动后才出现的目录也命中**)+ `import(pathToFileURL(resolved).href)` 的 shim;把第三方 import 下沉到「依赖就绪后才动态 import」的 impl 模块,入口顶层只用 `node:`。

- **`CLAUDE_PLUGIN_DATA` 到达钩子进程**(官方 plugins-reference:env 导出给 hook + MCP/LSP 子进程),且**按插件共享**——同一插件的多个 MCP server(如 chat+channel)与 SessionStart 钩子拿到**同一** `<plugin>-<marketplace>` data 目录,故 SessionStart 钩子 `npm ci` 进该目录、各 server 都能解析。(注:曾独立插件后合并的 server 会留下旧的独立 data 目录化石,空但无害。)

- **CC 与 SessionStart 钩子并发启动 MCP server,非串行门控**(CC 自有 MCP 日志 × 钩子 FS 写时刻自然实验 N=13,Δ 双向跨零)。故「钩子装依赖 vs server 启动」有真实竞态:server 入口须 node: 零依赖 bootstrap,在 CC 给的 **30000ms 连接超时**预算内轮询依赖哨兵(lockfile-hash)→ 就绪后才动态 import,超时则非零退出由 CC reconnect/下会话补连。

- 钩子要真零第三方依赖(cache 无 node_modules):vendor 掉唯一第三方(如 ulid,仿 eta),redis 等可选后端用 `await import()` 懒加载(静态链路不碰)。

- **bun 双 runtime(默认 bun、兼容 node)**(neighbors 后续改造,提交 fc8d9a0,真机实证):
  - **bun 连 `createRequire().resolve` 都不认 `NODE_PATH`**(node 认、bun 不认;裸 ESM import 两 runtime 都不认)。故上面那个靠 NODE_PATH 的 shim 是 **node-only**。**双 runtime 通用解**:把 `createRequire` **锚在依赖目录**(`createRequire(pathToFileURL(join(CLAUDE_PLUGIN_DATA,'x')).href)`)走**标准 node_modules 树查找**解析——不靠 NODE_PATH,node+bun 双通,且对进程启动后才出现的目录也命中。`.mcp.json` 可删 `NODE_PATH`。加**探测+回落**(resolve 探针包失败→回落 `createRequire(import.meta.url)`)防 CLAUDE_PLUGIN_DATA 被设为他用(别插件 data / shell 继承值)时误锚,dev/test 安全。
  - **`${user_config.KEY}` 可用于 `.mcp.json` 的 `command` 字段与 hook command**(官方 plugins-reference + 真机 /proc cmdline 实证 CC 真替换并 spawn)。故运行时可选:userConfig `RUNTIME` 默认 `"bun"`,`command:"${user_config.RUNTIME}"`,设 `node` 即整体切回。
  - **`bun test` 完整跑现有 `node:test` 套件**(零重写;须 `bun test`,非 `bun --test`)。测试里 spawn 子进程用 `process.execPath`(node-test→node、bun-test→bun)实现各 runtime 自测钩子。依赖装仍用 `npm ci`(单一 lockfile,两 runtime 的 node_modules 解析一致;运行时只决定 JS 怎么执行,不决定包管理器)。


worked example + 实施细节见仓库 `docs/superpowers/specs/2026-06-17-build-install-rework-v2-design.md` 实施记录 + `docs/ARCHITECTURE.md`。关联 [[self-consistent-needs-independent-oracle]]、[[pass-null-clean-not-self-validating]]。
