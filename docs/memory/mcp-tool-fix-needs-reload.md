---
name: mcp-tool-fix-needs-reload
description: MCP server/钩子在会话启动时载入代码——同会话改了 MCP 工具代码，运行中的工具调用仍跑旧代码；既无法 dogfood 自己的修复，用「刚修的工具」去协调时用的也是旧逻辑
metadata:
  type: project
---

本仓库的 MCP server（`intercom-server`/`channel-server`）与钩子脚本都在**进程 spawn（会话启动）时**把代码载入内存，此后磁盘上的编辑**不影响运行中的进程**——live 的工具调用跑的永远是会话启动时那份代码。要让改动生效得**重载插件 / 开新会话**（本插件按 commit-SHA 版本化，`/plugin update` + 新会话即拾取）。

两个推论，第二个最坑：

1. **无法在同会话里 dogfood 自己刚修的 MCP 工具**——你改了 `lock`/`send`/… 的实现并提交，但本会话再调它，仍是旧行为。验证只能靠测试（`bun test` 跑磁盘代码）或新会话。

2. **用「刚修的工具」去协调时，用的还是旧逻辑。** 战例（本会话）：修完 lock 的 stranding bug（给 `async:true` 订阅者自动 channel-wake）后，我用 `lock(release notify=one to=邻居)` 把锁交接给一个 `action:subscribe` 的 idle 邻居来协调——结果它**没被唤醒、枯坐 idle**。因为运行进程跑的是旧 `lockReleaseText`，交接时根本不发唤醒消息（正是我刚修的那个 bug）。**我用刚修好的工具去协调，却踩进了它修复前的行为**——交接邻居成了 stranding bug 的活样本。

**怎么不被坑**：判断「某操作会不会按新代码走」时，先问「这条路径由哪个**运行中**的进程执行？它的代码是什么时候载入的？」。需要可靠唤醒一个 idle 邻居时，别赌「刚改的机制」，用独立已验证的路径——一条显式 `send(wake:true)` 私信（channel-wake 路径独立于 lock 代码、且本环境 channel 推送恒可用，见 [[channels-always-available-patched]]）即能推醒（本会话实测：lock 交接没推醒，显式 wake:true 私信秒推醒，证明 channel-wake 本身正常、缺口纯在旧 lock 代码不发消息）。

与 [[cc-plugin-runtime-deps]] 互补：那条讲依赖**怎么被解析/装载**，本条讲业务**代码何时被载入**及其对同会话开发/协调的影响。
