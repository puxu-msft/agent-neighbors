# Capability 探测路 — 完整调查报告

> 这是 channel 推送去重 Tier2 中一条**已探索并最终放弃**的技术路线的完整记录。
> 探针脚本（`poc2.mjs`、`probe-server.mjs`）已删，但调查过程、证据与结论在此完整留档。
> 结论先行：**经 `getClientCapabilities()` 自动探测「推送是否落地」既不必要、也根本不可行**；
> Tier2 最终改用「插件启用即断言」（见 `FINDINGS.md`）。

## 1. 动机与假设

**问题**：默认 `DELIVERY_MODE=auto` 下，channel 已推送的消息仍被生命周期钩子重复显示（见 `FINDINGS.md` 问题复现）。
要安全去重，钩子必须知道「这条消息经 channel 真送达了上下文」。

**核心障碍**：channel 推送是 fire-and-forget——`server.notification(...).catch(()=>{})`（channel-server.mjs）。
泵**无条件**推进 chancursor，但 CC 未带 `--dangerously-load-development-channels`（或插件不在 allowlist）时推送被**静默丢弃**、游标却照进。
故「游标说已推」≠「内容真到上下文」。auto 下按 chancursor 去重有**假阳性 → 丢消息**风险。这正是 golden-puma 把 Step1+2 去重门控在 explicit `DELIVERY_MODE=channel` 的原因。

**假设（本路线）**：能否让 channel-server 在 `connect` 后经 MCP 握手读到的 **client capability** 判断「推送会落地」，
据以自动把 effective 模式升为 `channel`（开去重），无需手动配置？

## 2. POC2 — server 能否读到 client 能力声明（`poc2.mjs`，已删）

**方法**：用 MCP SDK 的 `InMemoryTransport` 把一个 `Client` 接到 `buildChannelServer()`，
Client 在 `capabilities` 里声明 `experimental: { 'claude/channel': {} }`，
server 侧 `server.server.getClientCapabilities()` 读取。

**提案的判定函数**：
```js
function effectiveMode(rawMode, caps) {
  if (rawMode !== 'auto') return rawMode            // channel/hooks 显式 → 原样
  const channelCapable = !!(caps?.experimental?.['claude/channel'])
  return channelCapable ? 'channel' : 'auto'        // auto: 仅当 client 声明 channel 能力才升级去重
}
```

**结果（全过）**：
| client 声明 channel | config | → effective |
|---|---|---|
| 是 | auto | channel（去重） |
| 否 | auto | auto（不去重，降级安全） |
| —（是） | channel | channel |
| —（是） | hooks | hooks |

**证到的**：SDK 侧 `getClientCapabilities()` 确实能读到 client 握手声明的 capabilities（`experimental` 为开放 record），
判定逻辑成立。**但这只证「IF client 声明，server 读得到」——是循环的，没证真实 CC 会不会声明。**

## 3. Probe — 真实 CC-under-patch 到底声明不声明（`probe-server.mjs`，已删）

**方法**：一个极简独立 MCP server，`connect` 后轮询 `getClientCapabilities()` 落盘 `/tmp/neighbors-cap-probe.json`，
注册进项目根 `.mcp.json`，由真实 CC 启动握手后读结果。

### 3a. 踩坑①：`.mcp.json` 路径变量未展开 → `-32000 Connection closed`

首版 `args: ["${CLAUDE_PROJECT_DIR}/exp/channel-dedup-poc/probe-server.mjs"]` → CC 报 `MCP error -32000: Connection closed`。
查 `~/.cache/claude-cli-nodejs/.../mcp-logs-capprobe/*.jsonl` 见真因：
```
Cannot find module '/home/xp/src/neighbors/${CLAUDE_PROJECT_DIR}/exp/channel-dedup-poc/probe-server.mjs'
```
**根因**：项目根 `.mcp.json` 的 `args` **不自动展开裸 `${CLAUDE_PROJECT_DIR}`**（那是**插件** `.mcp.json` 才有的待遇）；
项目根/用户级须带默认值 `${CLAUDE_PROJECT_DIR:-.}`。已沉淀记忆 `mcp-json-project-dir-default`。

### 3b. 踩坑②：过早快照 → `hasExperimentalChannel:false` 不可采信

修好路径后探针成功握手并写盘，结果：
```json
"clientCapabilities": { "elicitation": {"form":{}}, "roots": {} },
"hasExperimentalChannel": false
```
**但这是过早快照，不可信**：probe-server 的 bug 是「首次读到非空 caps 即写一次就停」，
快照定格在 **09:06:38**，而同会话 MCP 日志显示 channel 相关注册在其后才发生：
```
09:06:38 Successfully connected / Connection established
09:07:31 Channel notifications re-registered after reconnect
09:10:03 Channel notifications re-registered after reconnect
09:11:26 Channel notifications re-registered after reconnect
```
即探针在 channel 注册**之前**就定格了，`false` 不能据以断言「capability 不存在」。
其后该 `/tmp` 文件又被邻居会话 azure-owl 手写覆盖成环境摘要（非 capability dump），进一步污染。
**净结论：probe 的经验性结果 inconclusive，不予采信。**

## 4. 决定性结论：自动检测落地**根本不可行**（cobalt-raven）

cobalt-raven 从其早先对 `channel-server.mjs` 时序的审查给出决定性事实：

> channel 推送是 fire-and-forget（`server.notification(...).catch(()=>{})`），
> **接收侧没有任何 hook / 文件写点**会在 agent 真正消费 `<channel>` 事件时触发。

因此「推送落地」这件事 **channel 侧无法被动确定性记录**——无论 capability 声明与否。可行的确定性来源只剩两条：
1. **本环境前提下**（channels 恒可用、推送必落地）：「server 已推（chancursor 进）== 已落地」，无须探测；
2. **未 patch 下**：只收不回的会话**无可观测痕迹**，需 agent 侧主动留痕（消费后写 `.channel-latch`），
   但「agent 何时写、由谁触发」是开放且非确定的难题（latch 形态，本次未采，留给 de-dup owner）。

并且 golden-puma 的命门(2)补充：client capability 握手声明的是「CC 支持 channel 协议」这一**特性维度**，
**大概率非 server-allowlist-aware**——即便读到 `experimental['claude/channel']`，也可能是「特性开」而非「本 server 推会落地」，
flag 开但插件不在 allowlist 时仍假阳性丢消息。所以 capability 即便可读，作为落地信号也**语义不足**。

## 5. 放弃的两条独立理由

1. **不必要**：用户前提 `channels-always-available-patched`——推送恒落地，无须探测。
2. **不可行**：接收侧无 hook，落地无法被动确定性检测；capability 即便可读也非 allowlist-aware、语义不足。

## 6. 替代方案（已落 main）

自动既不可能，改用 **「启用 neighbors-channel 插件」本身作 Tier1 断言**：
把 channel 插件 `plugin.json` 的 `DELIVERY_MODE` 默认 `auto→channel`（commit f5168fe）。
启用即声明「我用 channel 推送且它落地」→ 两处 `==='channel'` 去重门控自然通过、零改去重逻辑。详见 `FINDINGS.md`。

## 附：本路线沉淀的可复用知识
- `mcp-json-project-dir-default`（记忆）：项目根 `.mcp.json` 须用 `${CLAUDE_PROJECT_DIR:-.}`。
- MCP server 可经 `server.server.getClientCapabilities()` 读 client 握手声明（`experimental` 开放 record）——
  本身可行，只是对「落地检测」语义不足。
- 一次性探针读真实 CC 能力：注册进 `.mcp.json` + 新会话握手 + 落盘；注意「写一次即停」会拿到过早快照，应持续轮询/记录最新态。
