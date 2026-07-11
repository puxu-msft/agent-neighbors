---
name: cc-plugin-runtime-deps
description: CC 插件运行时依赖加载的几条非显然事实(裸 ESM import 不走 NODE_PATH 且 bun 连 createRequire.resolve 也不认→改锚定 PLUGIN_DATA、CLAUDE_PLUGIN_DATA 到达钩子且按插件共享、MCP 与 SessionStart 并发、bun test 兼容 node:test;**hooks command 里 ${user_config.X} 不回落 default 会致钩子全废、未设选项不导出进程 env→runtime 选择须用 run-js.sh 探测包装而非 CC 变量展开**);均经独立 oracle/真机实证
metadata: 
  node_type: memory
  type: reference
  originSessionId: 659585d3-80ac-4454-8e9d-84b63be55fea
---

为「marketplace 插件运行时装第三方依赖」(neighbors C′ 改造)实证的 CC/Node 事实,均独立 oracle 验过(非文档假设——v1 就栽在凭文档假设 CC 行为):

- **裸 ESM `import 'pkg'` 不走 `NODE_PATH`**(实测 `ERR_MODULE_NOT_FOUND`)。`NODE_PATH`/`module.globalPaths` 仅对 **CJS `require`** 生效。纯 ESM 插件要在运行时解析「装在别处(如 `${CLAUDE_PLUGIN_DATA}/node_modules`)的依赖」,须用 `createRequire(import.meta.url).resolve(spec)`(走 NODE_PATH,**且对进程启动后才出现的目录也命中**)+ `import(pathToFileURL(resolved).href)` 的 shim;把第三方 import 下沉到「依赖就绪后才动态 import」的 impl 模块,入口顶层只用 `node:`。

- **`CLAUDE_PLUGIN_DATA` 到达钩子进程**(官方 plugins-reference:env 导出给 hook + MCP/LSP 子进程),且**按插件共享**——同一插件的多个 MCP server(如 chat+channel)与 SessionStart 钩子拿到**同一** `<plugin>-<marketplace>` data 目录,故 SessionStart 钩子 `npm ci` 进该目录、各 server 都能解析。(注:曾独立插件后合并的 server 会留下旧的独立 data 目录化石,空但无害。)

- **CC 与 SessionStart 钩子并发启动 MCP server,非串行门控**(CC 自有 MCP 日志 × 钩子 FS 写时刻自然实验 N=13,Δ 双向跨零)。故「钩子装依赖 vs server 启动」有真实竞态。**化解已从被动→主动**(提交 dab8993,原被动方案有真实失败面:lockfile 变更后哨兵 key 变、钩子没在 28s 内写出新哨兵→server `exit(1)`、会话内零前进、死锁到要人手动跑 ensure-deps):server 入口仍 node: 零依赖 bootstrap,但改 `ensureDepsReady()`——**缺哨兵时 bootstrap 自己装**(安装逻辑单点化进 `mcp/_ensure-deps-core.mjs` 共享核心,与钩子复用同一把 pid+TTL 锁;钩子降级为预热),不再赌钩子先赢竞态。需依赖的进程＝生产依赖的进程,竞态不再是正确性依赖。常态 npm cache 热数秒就绪;冷装 `npm ci` 超 CC 30000ms 连接硬上限时本次 `exit(1)`,由钩子(独立进程、不受单连接预算约束)后台装完写哨兵→下次连接/会话**确定性自愈**。教训:**bootstrap 别做被动 waiter 等侧信道(可永久超时零前进),要做主动 ensurer**。

- 钩子要真零第三方依赖(cache 无 node_modules):vendor 掉唯一第三方(如 ulid,仿 eta),redis 等可选后端用 `await import()` 懒加载(静态链路不碰)。

- **bun 双 runtime(默认 bun、兼容 node)**(neighbors 后续改造,提交 fc8d9a0,真机实证):
  - **bun 连 `createRequire().resolve` 都不认 `NODE_PATH`**(node 认、bun 不认;裸 ESM import 两 runtime 都不认)。故上面那个靠 NODE_PATH 的 shim 是 **node-only**。**双 runtime 通用解**:把 `createRequire` **锚在依赖目录**(`createRequire(pathToFileURL(join(CLAUDE_PLUGIN_DATA,'x')).href)`)走**标准 node_modules 树查找**解析——不靠 NODE_PATH,node+bun 双通,且对进程启动后才出现的目录也命中。`.mcp.json` 可删 `NODE_PATH`。加**探测+回落**(resolve 探针包失败→回落 `createRequire(import.meta.url)`)防 CLAUDE_PLUGIN_DATA 被设为他用(别插件 data / shell 继承值)时误锚,dev/test 安全。
  - **`${user_config.KEY}` 可用于 `.mcp.json` 的 `command` 字段与 hook command**(官方 plugins-reference + 真机 /proc cmdline 实证 CC 真替换并 spawn)。**但 2026-07-10 实证两个致命陷阱(把 `command:"${user_config.RUNTIME}"` 当稳定 runtime 选择的前提打脸)**:① **CC 展开 hooks command 里的 `${user_config.X}` 时不回落 userConfig `default`**——未显式设该选项时 command 报 `Plugin option "X" isn't set` 直接失败(mcp.json 的 command 侧却回落 default,两侧不一致、CC 未文档化);故 `hooks.json` 用 `${user_config.RUNTIME}` 时,插件重装/未设 RUNTIME → **四钩子全废、会话隐身**(本仓库真机根因)。② **未设置(仅 default)的 userConfig 不导出进程 env**(实测:RUNTIME 未设时 mcp server `/proc/<pid>/environ` **无** `CLAUDE_PLUGIN_OPTION_RUNTIME`;文档说「导出到子进程/钩子」但只导出**显式设**的值)。**双通解**:别把 runtime 选择押在 CC 变量展开——用一个 `scripts/run-js.sh`(bash + `shopt -s execfail`)包装,`command:"bash run-js.sh 入口.mjs"`,脚本内按 `$CC_PLUGIN_RUNTIME`→`$CLAUDE_PLUGIN_OPTION_RUNTIME`(均须**非空 + `command -v` 可解析**才采纳,挡空串/未展开字面量/无效值)→探测 `bun`→`node`→`exec`。**探测是 default 唯一真源、env 只是校验后的可选覆盖**(呼应 config.mjs「不信 env 默认导出」)。可靠的统一覆盖=`CC_PLUGIN_RUNTIME`(settings.json `env`,对「CC 是否注入 user_config 到进程 env」免疫)。`exec` 保 fd0/1/2(MCP stdio 不断)+PID 不变(不留孤儿、不破坏 exitOnDisconnect)+透传退出码/env/argv,故务必 `exec`、绝不 `&`/子 shell。修复全录见 [[channels-always-available-patched]] 的 07-10 纠偏 + `plugins/intercom/docs/plan-hook-runtime-and-server-selfregister.md`。
  - **`bun test` 完整跑现有 `node:test` 套件**(零重写;须 `bun test`,非 `bun --test`)。测试里 spawn 子进程用 `process.execPath`(node-test→node、bun-test→bun)实现各 runtime 自测钩子。依赖装仍用 `npm ci`(单一 lockfile,两 runtime 的 node_modules 解析一致;运行时只决定 JS 怎么执行,不决定包管理器)。


worked example + 实施细节见仓库 `plugins/intercom/docs/archive/specs/2026-06-17-build-install-rework-v2-design.md` 实施记录 + `plugins/intercom/docs/ARCHITECTURE.md`。关联 skill `.claude/skills/intercom-test-discipline`（自家两端共享的假设不当判据、独立 oracle）、skill `verifying-authoritative-claims`（通过/空/干净不自证）。
