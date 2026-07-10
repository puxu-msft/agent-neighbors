# 合并 `neighbors-channel` 插件进 `neighbors`(留两 server)+ 删冗余 `reply` 工具

## Context(为什么做这个)

`channel` 推送服务器当初被拆成独立插件 `neighbors-channel`,理由有三:① 需 CC 带 `--dangerously-load-development-channels` 才生效的门控;② 研究预览不稳定、让用户自愿 opt-in;③ 用"是否启用该插件"当去重断言(plugin.json 默认 `DELIVERY_MODE=channel`)。

用户已给 CC 打补丁使 channel 推送恒落地、且不在乎预览稳定性 → 理由 ①② 消失,③ 随之失效(推送恒在线时去重可直接由旋钮默认决定)。独立插件只剩成本:userConfig 四键重复声明、两步安装、`DELIVERY_MODE` 三态里 `auto`/`hooks` 兜底基本变死配置。

同时,`reply`(channel server 的工具)在功能上是 `send` 的**严格子集**(参数少一个 `expects_reply`,两者都走同一 `send-core.sendMessage`),两插件并存时纯属重复表面。

**目标产物**:单个 `neighbors` 插件,其 `.mcp.json` 注册两个 MCP server `chat`+`channel`;`channel` server 退化为纯推送泵(零工具);`reply` 删除,所有发送走 `chat.send`。**保留两个 server 进程**(故障隔离:长生命周期推送泵 vs 无状态工具server,泵崩不拖垮工具)。

## 用户已拍板的两点

1. **去重断言落地** = 保留 `DELIVERY_MODE` 为显式旋钮,合并后单 plugin.json 默认改 `channel`。**钩子门 `channelMode(sid)==='channel'` 一字不动**(on-stop/on-post-tool-use 不碰)→ 去重行为完全保持。
2. **`reply` 随本次合并一并删**(折叠进 `send`)。

---

## 改动集

### A. 移动 + 合并 server(机械,无逻辑改动)
- 移动源文件:`plugins/neighbors-channel/mcp/channel-server.mjs` → `plugins/neighbors/mcp/channel-server.mjs`。
  - **相对 import 深度不变**(两处都是 `mcp/`→plugin→`plugins/`→root 三跳),`../../../common/lib/` 无需改。已核。
- `build/build.mjs` ENTRIES(L33):channel 入口/出口路径重指到 `plugins/neighbors/mcp/channel-server.{mjs,bundle.mjs}`。
- 合并 `.mcp.json`:把 `channel` server 条目加进 `plugins/neighbors/.mcp.json`(`mcpServers` 是 map,可并列 `chat`+`channel`)。bundle 路径用 `${CLAUDE_PLUGIN_ROOT}/mcp/channel-server.bundle.mjs`。
  - **`DELIVERY_MODE` 转发**:只 `channel` server 条目转发 `CLAUDE_PLUGIN_OPTION_DELIVERY_MODE`(它是 marker 内容生产者,[channel-server.mjs:97/118](plugins/neighbors-channel/mcp/channel-server.mjs#L97)),`chat` 条目保持现有 env 集不变。核心钩子的 `deliveryMode()` 从钩子自身 env 读、与 .mcp.json 无关,合并不影响。
- 删除整个 `plugins/neighbors-channel/` 目录(plugin.json、.mcp.json、mcp/、旧 bundle)。

### B. plugin.json(合并 userConfig + 翻默认)
- `plugins/neighbors/.claude-plugin/plugin.json`:`DELIVERY_MODE` userConfig 默认 `auto` → **`channel`**,描述改为"默认 channel:channel 已推送的消息钩子去重;`hooks`=忽略 channel 始终钩子唤醒;`auto`=让位但不去重(保守)"(去掉"装本插件即断言"的旧框架,因已无第二插件)。其余四键(SCOPE/BROADCAST_MIN_INTERVAL/MESSAGE_MAX_CHARS/STATUS_MAX_CHARS)已存在,无需动。
- `marketplace.json`:删 `neighbors-channel` 条目(L12-16),仅留 `neighbors`。

### C. 删 `reply` 工具(随合并)
- `plugins/neighbors/mcp/channel-server.mjs`(移动后):删 `registerTool('reply', …)` 块;`buildChannelServer` 只建 server(留 `instructions` + `claude/channel` capability)、不注册任何工具。
  - 清死 import:`z`、`aliasField`、`sendMessage`、`aliasResolveBudget`、`descReply`、`channelAliasNotReady`。**保留** `resolveAlias`(pump 需别名)、`channelInstructions`、其余。(复审已逐一核实死/活,无遗漏。)
  - **零工具 server 的 `tools/list`**(复审 BLOCKER 2):SDK 的 `tools` capability 由 `registerTool()` 懒注册;零工具 → server **不广播 tools capability、无 `tools/list` handler**。合规客户端按 capability 门控不会探测,故生产应无碍——但**须实测**(见验证 ④):若 CC 仍探测并报错,再退而显式广播空 tools capability。construct `McpServer` + `connect()` 本身合法(pump 照常)。
- `common/lib/messages.mjs`:
  - 删 `descReply`(L76-84,唯一消费者是 reply 注册 + 其双语测试 → 死码)。
  - 改 `channelInstructions`(L85)文案:"用 reply 工具回复"→"用 send 工具回复"。**这是 channel server 实时 served 的 MCP instructions(agent 当场可见),reply 删后留旧文案=活跃错误指令,非装饰**。须改;别名自动注入语义保持(send 经 chat server 同样自动回填 from)。
  - `channelAliasNotReady` 保留(neighbors-server 4 个 handler 仍用)。
- mirror(`plugins/neighbors/scripts/lib/messages.mjs`,`descReply` L78 / `channelInstructions` L87)由 `node build/build.mjs` 重生,不手改;CI `git diff --exit-code` 兜底防漏 build。

### D. 测试
- `tests/channel-server.test.mjs`:
  - import 路径 L10/L183 → `plugins/neighbors/mcp/channel-server.mjs`。
  - 删 reply-工具测试:L48-55(工具列表含 reply)、L59-66(reply→send)、L135-144(reply 抛 alias-not-ready)。pump 推送测试(L80-202 主体)保留。
  - L193-198(plugin.json 默认 `DELIVERY_MODE=channel`)→ 改读合并后的 `plugins/neighbors/.claude-plugin/plugin.json`,断言默认 `channel`。
  - capability handshake(L40-44)保留。
- `tests/plugin-assets.test.mjs`:
  - L58-66(双插件边界:core=['chat']、channel=['channel'])→ 重写为单 `.mcp.json` 恰含 `['channel','chat']`。
  - L68-79(channel 插件 plugin.json 命名 + userConfig 子集)→ 重指 `neighbors` plugin.json,断言其 userConfig 声明了 .mcp.json 引用的所有键(含 `DELIVERY_MODE`)。删 `CHANNEL` 常量。
- `tests/bundle-freshness.test.mjs`:**(复审 BLOCKER 1)** 不止 L91 路径——L87-105 的 channel bundle 隔离冒烟测试 L99-100 `listTools()` 断言 `reply` 存在,reply 删后必 fail/reject。改写为:断言 server handshake 暴露 `claude/channel` capability + bundle 自包含(不 `listTools`,或断言零工具/捕获 method-not-found),不再断言 reply。ENTRIES 自动跟随路径。
- `tests/messages-bilingual.test.mjs`:L47/L65 对 `descReply` 的断言 → 删。
- `tests/mcp-server.test.mjs`:L175-178 chat 工具列表 `['list','lock','lock_list','read','send','status']` **不变**(reply 本就不在 chat;现 reply 全局消失,此断言仍有效守护)。
- `tests/request-reply.test.mjs`、`tests/server-outputs.test.mjs`:**不动**——测的是 `send(expects_reply)` 机制(另一个"reply"),与本次无关。
- 删测试块时按**整块**删(含 `await client.close()`/`finally` 收尾),plan 给的行范围为起点近似值,以块边界为准。

### E. 构建 + scripts + 本仓自身配置
- 跑 `node build/build.mjs`:重生两 bundle(channel 落新路径)+ mirror;**删旧** `plugins/neighbors-channel/mcp/channel-server.bundle.mjs`(随目录删除——`build.mjs` 只 `rmSync` mirror dest,不清旧 channel bundle,故靠 `git rm` 目录移除)。CI(`.github/workflows/ci.yml` `git diff --exit-code -- plugins/ common/`)强制零漂移,bundle/mirror 必须 commit。
- `scripts/reload-plugins.sh`:L7 删 `neighbors-channel@neighbors-marketplace` 更新行。
- **`.claude/settings.json`(复审 BLOCKER 3,本仓 dogfooding 配置,方案原漏)**:删过时 `mcp__plugin_neighbors-channel_channel__reply` allowlist 条目(L12)+ `enabledPlugins` 里 `"neighbors-channel@neighbors-marketplace": true`(L35)。`enabledMcpjsonServers: ["chat","channel"]` **保留**(两 server 仍在合并插件下)。此文件多会话共享,改前 lock + 知会邻居。

### F. 文档(load-bearing 部分重写)
- `docs/ARCHITECTURE.md`:§8(L110-124,整节:channel 改述为"`neighbors` 插件下的第二个 server"、删 reply 工具描述、保留门控说明但点明已可补丁绕过)、§3 L33(两 bundle 仍在但同属一插件)、§13 表 L206(`DELIVERY_MODE`:单插件默认 channel)、§15 L224、§2 L17/24、L90 括注。§10.3 等"请求/应答机制"的 reply **不动**。
- `README.md`:L42 指针句("只提供下面这个 `reply` 工具")+ L44-46 整个 channel 工具表(表头+reply 行)删除;L48-54(channel 段落、门控)/L110(config 表 DELIVERY_MODE);`docs/README.md` L28(组件表:路径→`plugins/neighbors/mcp/`、"push + reply"→"push"、插件名);`CONTRIBUTING.md` L16(build 路径契约,两 bundle 仍在但同属一插件)。
- `CHANGELOG.md`:追加一条合并条目(历史段不改写)。

### G. 协调(执行期,非 plan)
- 开工先 `lock` 认领:`plugins/`、`docs/ARCHITECTURE.md`、`common/lib/messages.mjs`、`tests/`、`build/build.mjs`、`marketplace.json`。
- **ping crimson-fox**(`expects_reply:true`):告知合并将删 channel 插件、`DELIVERY_MODE` 转为旋钮默认 channel 取代"插件存在即断言"、我**不碰** on-stop/on-post 门逻辑(零文件冲突),其"flip vs !==null"决策因合并而 moot;确认他未在改 channel-server/plugin manifests/DELIVERY_MODE。得确认后再落 manifest 改动。
- crimson-hawk(read→query)当前未碰 messages.mjs;我对 messages.mjs 的改动很小(删 1 accessor + 改 1 文案),落地前 lock + 知会。
- 按 git-commit-per-stage:A+B+C 一组(合并+删 reply 的代码)、D 测试、E build 产物、F 文档,分阶段 conventional commit;fine-grained `git add -- <paths>`。

---

## 验证

1. **单测全绿**:`node --test`(或项目脚本)。重点 `tests/channel-server.test.mjs`(pump 推送仍通、reply 测试已删)、`tests/plugin-assets.test.mjs`(单 .mcp.json 双 server 边界)、`tests/bundle-freshness.test.mjs`(新路径 byte-exact + 不再断言 reply)、`tests/messages-bilingual.test.mjs`(无 descReply)。
2. **bundle/mirror 零漂移**:`node build/build.mjs` 后 `git diff --exit-code -- plugins/ common/` 干净(模拟 CI)。
3. **server 自包含冒烟**:`node plugins/neighbors/mcp/channel-server.bundle.mjs` 能起(stdio 等待),且 bundle 不引用外部 `common/lib`(grep 确认已内联)。
4. **零工具 server × CC 行为(复审 BLOCKER 2)**:实测 CC 加载合并插件后,`channel` server 不报错——确认 CC 按 capability 门控、不对未广播 tools 的 server 调 `tools/list`。若 CC 仍探测报错 → 退而在 `buildChannelServer` 显式广播空 tools capability。`chat` server 工具恰为 `send/list/status/read/lock/lock_list`(无 reply)。
5. **去重链实测(复审 SHOULD-FIX 4,关键)**:现行 `neighbors-channel` 插件**已**用同一 `default=channel` + `.mcp.json` forward 且去重工作正常 → 合并是把同一 default+forward 原样平移进单插件,**行为按构造保持**。但 `${user_config.DELIVERY_MODE}` unset 解析为 default 还是空串,repo 旧 spec 标注"未定"(SCOPE 因 default 与空串 fallback 都=worktree 而掩盖了歧义;DELIVERY_MODE 的 default=channel 与空串→auto **分叉**)。故**必须实测**:DELIVERY_MODE 留空启动,确认 marker 文件 `.channel/<sid>.live` 内容为 `channel`(非 `auto`)→ `channelMode==='channel'` → 去重生效。单测直接设 env、测不到这条,只有真启动能验。
6. **目录清洁**:`plugins/neighbors-channel/` 已删除;`marketplace.json` 仅一插件;`.claude/settings.json` 无 reply allowlist / neighbors-channel enabledPlugins 残留;`grep -rn neighbors-channel`(排除 worktrees/CHANGELOG 历史)无 load-bearing 残留。

## 复审

落地前已派独立对抗 subagent 复审本方案(用户要求)。实施完成、报告前再派独立对抗复审达成共识(按既有纪律)。
