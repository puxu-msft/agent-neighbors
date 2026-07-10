# Form C — MA-backed ACP adapter + the permission/custom-tool control plane

## Context — 为什么做这个

`acp-adapter/` 现在只能用本地 Agent SDK 驱动 claude。设计文档([managed-agents-and-acp.md](../../src/neighbors/claude-remote-3rd/acp-adapter/docs/managed-agents-and-acp.md))早写明的「Form C」——让 ACP adapter 改用 `managed-agents-api/`(本地 MA wire 后端)作为执行后端——一直是**纸面就绪、实现为零**。

上一轮 review 暴露:`managed-agents-api` 在 PoC 阶段**自觉砍掉了权限/自定义工具控制平面**([2026-06-24-ma-local-backend-design.md](../../src/neighbors/claude-remote-3rd/managed-agents-api/docs/2026-06-24-ma-local-backend-design.md) §2 line 33 显式 out-of-scope `tool_confirmation`/custom tools)。它没被更早发现,是因为:① 它是**记录在案的 PoC scope 切割**,不是漏掉的 bug;② Form-C 分析停在**协议高度**、从没核对后端实现;③ Form C 本身被推迟、**从没集成测试跨接缝去打它**。本工作单元同时(a)补齐 `managed-agents-api` 的控制平面,(b)实现 Form C driver,(c)建立那个**本会捉到 gap 的 3 层 E2E**。

目标(用户已定):权限门 **+** custom_tool 一起做;计费 live 测试已授权。

## 承重事实(已核实)

- **原始 control 线协议已被真实捕获**:`control_request{request_id, request:{subtype:"can_use_tool", tool_name, input, tool_use_id, ...}}`(claude stdout)↔ `control_response{response:{subtype:"success", request_id, response:{behavior:"allow"|"deny", updatedInput?}}}`(claude stdin)。fixture: [tool-turn.wire.out.jsonl](../../src/neighbors/claude-remote-3rd/acp-adapter/test/fixtures/tool-turn.wire.out.jsonl) / `.in.jsonl`。可复用实现: [ccr-ingress/src/protocol.mjs:48-66](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/protocol.mjs)(`findControlRequests`/`controlResponse`)、[tool-mitm.mjs:14-29](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/capabilities/tool-mitm.mjs)。
- **custom_tool 可经注入式 MCP server 实现**:[ccr-ingress/src/capabilities/mcp-inject.mjs](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/capabilities/mcp-inject.mjs) 已证明经 `mcp_message` control_request(initialize/tools/list/tools/call)扮 MCP 后端 → agent 「看见」并调用一个工具、收到我们的返回值。
- **SDK `.d.ts` 是保真 oracle**: [events.d.ts](../../src/neighbors/claude-remote-3rd/managed-agents-api/node_modules/@anthropic-ai/sdk/resources/beta/sessions/events.d.ts) pins:`stop_reason ∈ {end_turn}|{requires_action, event_ids:string[]}|{retries_exhausted}`;`agent.tool_use` = `{id, name, input, evaluated_permission?}`(**注意**当前 [translate.ts:11-12](../../src/neighbors/claude-remote-3rd/managed-agents-api/cloud-driver/translate.ts) 错发 `{tool_use_id, tool_name}`);`user.tool_confirmation` = `{result:"allow"|"deny", tool_use_id, deny_message?}`,其中 `tool_use_id` === blocking `agent.tool_use` 事件的 `id`;`agent.custom_tool_use`/`user.custom_tool_result{custom_tool_use_id, content?, is_error?}` 均已定义。
- **acp-adapter 接缝** = [session.ts:258-280](../../src/neighbors/claude-remote-3rd/acp-adapter/src/session.ts)(`sdk.query`+`tapSessionId`);下游 `driveTurn`→`reduce`→`connection.sessionUpdate` 已对内部 `SdkMessage` union([reducer/types.ts:113-118](../../src/neighbors/claude-remote-3rd/acp-adapter/src/reducer/types.ts))中立。MA client 面: [remote-client/client.mjs](../../src/neighbors/claude-remote-3rd/managed-agents-api/remote-client/client.mjs)。

## 工作流总览(依赖序)

```
A0(PoC gate: 权限线) → A1 → A2 → A3        managed-agents-api 权限门
D0(PoC gate: custom_tool 线) → D1 → D2      managed-agents-api custom_tool(依赖 A2 的 requires_action 机器)
B0(Driver 重构) → B1 → B2 → B3              acp-adapter Driver + MA driver
C1(3 层 E2E) → C2(docs)                      集成 + 收尾
```

A 与 B 独立到 C1;D 依赖 A2(共用 requires_action 状态机)+ B 的 driver;C1 需要 A3+D2+B3。每阶段 **build green → 精确 pathspec commit**(共享工作树,只提交本阶段路径,绝不 `git add -A`)。每阶段 tests/fixtures 先行(RED)→ 实现(GREEN)→ 独立对抗复审 → 提交。

---

## 关键修正(来自对计划本身的对抗复审 —— 已折叠进下文)

1. **B0 不得改 `createSessionManager` 第二参类型**。现有 15+ `session.test.ts` 用例把 fake `AgentSdk` 注入第二位参([session.test.ts:56-85](../../src/neighbors/claude-remote-3rd/acp-adapter/test/session.test.ts) `fakeSdk()`)。保持 `createSessionManager(connection, sdk: AgentSdk = defaultAgentSdk)`,在内部用 `sdk` 构造 `LocalSdkDriver`——这样所有现存测试**逐字保持绿**。
2. **`ResolvePermission` 不是 `createCanUseTool` 的 drop-in**。后者签名是 `(toolName, input, options{toolUseID, signal?, suggestions?})`(positional,`toolUseID` 大写)。需显式 shim,且**捕获 cancel 抛出**(`mapPermissionOutcome` 在 cancel 时 throw `"Tool use aborted"`,[permission.ts:125](../../src/neighbors/claude-remote-3rd/acp-adapter/src/reducer/permission.ts))→ MA driver 须接住并发 `user.tool_confirmation{result:"deny"}`(或 interrupt)让 child 解阻,再传播取消。
3. **A3 的「不扰动 plain turn」gate 是空的**:[live.smoke.test.ts](../../src/neighbors/claude-remote-3rd/managed-agents-api/test/live.smoke.test.ts) 硬编码自己的 argv、不走 `DEFAULT_ARGV`。**注意**:`DEFAULT_ARGV` 在 [main.ts:7](../../src/neighbors/claude-remote-3rd/managed-agents-api/main.ts) 未导出、且 main.ts 导入即起 `Bun.serve`(副作用)——**不能 import main.ts 来共享**。remedy:先把 `DEFAULT_ARGV` 抽到无副作用模块(如 `core/argv.ts`)并导出,或(更省)直接加一条「带 flag 的 plain turn」live 用例。两者择一,否则 flag 回归测不到。
4. **#7 安全:`updatedInput`-over-MA 静默降级**。MA `user.tool_confirmation` **无 `updatedInput` 字段**(oracle 确认)。本地 `canUseTool` 路径会在 allow 时改写 input(path-sandbox/命令净化)。over MA 若 allow-as-is 会**defeat 权限策略**→ **fail-closed**:若 `mapPermissionOutcome` 返回的 `updatedInput` 与原 input **深比较不等**(非引用比较——`mapPermissionOutcome` 正常 allow 返回的是原 `toolInput` 同一引用、不会误伤),MA driver 必须 **deny** 而非 allow-as-is,并 alert(符合 secure-by-default)。
5. **B2 cancel 必须真取消 ACP turn,不止解阻 child**。本地 `canUseTool` 的 cancel 语义是 throw 终止**整个 turn**;over MA 发 `user.tool_confirmation{result:"deny"}` 只解阻 child——B2 接住 throw 发 deny 后,**还须 abort/重抛让 SSE 读循环停、`driveTurn` 收到 cancelled**,否则 deny 后 turn 静默继续。
6. **B0 `getSessionMessages` 只把 fetch 走 driver**:`replaySessionHistory`/`backfillMessageMap`(session.ts)取完消息后在 manager 侧 `indexTranscript`——driver 只负责取,索引留在 manager。
7. 杂项:A2 control_response 镜像 `tool-mitm.mjs`(默认**不带** `toolUseID`,除非 A0 证明需要);字段从 `cr.request.*` 取(非 `cr.*`);A1/A2 的 `translate.ts` 重叠编辑合并进 A1(A2 不在 pathspec 里再列 translate.ts);doc 链接编辑时**重新 grep** `../../sessions/` 而非信行号清单。

### Workstream D 专项修正(custom_tool —— 二次复审发现的最弱面)

8. **D0 的 STOP 条件要钉在「注册」机制,不是 mcp-inject 应答器**。[mcp-inject.mjs](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/capabilities/mcp-inject.mjs) 只是 `tools/call` 的**应答器**;承重件是**注册** sdk-type server 的 `control_request{subtype:"mcp_set_servers", servers:{...}}`(真 payload [ccr-ingress/payloads/l-mcpsdk.json](../../src/neighbors/claude-remote-3rd/ccr-ingress/payloads/l-mcpsdk.json);机制 `ccr-ingress/findings/10-full-control-surface.md:110-116`)。ccr 把它推在 SSE 数据面;**MA 没有数据面**,须作为 **stdin control_request** 注入(stdin 控制请求已证可行:`tool-turn.wire.in.jsonl` 显示 host 经 stdin 发 `initialize`/`interrupt`,但 `mcp_set_servers` 经 stdin 在 `claude --print` 下**未证**)。MA 也**无 `--mcp-config`/`mcpServers` spawn 处理**(全是空 `[]` 字段)。→ **D0 必须证「`mcp_set_servers` via stdin 在 `claude --print` stream-json 下注册成功并被调用」**,否则 D 全线(+C1 custom-tool 断言)塌;A/B/C-permission 可独立交付(依赖图已隔离 D)。
9. **D2 是 4 个隐藏子系统、不是一句话**:acp-adapter `src/` 现**零** client-tool 注册/执行代码(`mcpServers` 只出现在测试里的 `[]` 字面量、从不消费)。D2 实为:(1) acp-adapter 客户端工具**注册表**;(2) **执行器**;(3) **MA agent-create 时声明** custom tools(经 agent/env 配置,`core/types.ts` 的 `tools:[]`/`mcp_servers:[]` 现是 `unknown[]`、从不接到 spawn);(4) #8 的 `mcp_set_servers` 注入。计划须按 4 件拆 D2,别压一行。
10. **pending map 要带 kind 判别,别和权限混**:custom_tool 的关联键是 JSON-RPC `message.id` + `server_name`(在 `cr.request.message` 内),用户面 id 是 `agent.custom_tool_use.id` 回显成 `user.custom_tool_result.custom_tool_use_id`(**非** `tool_use_id`)。A2/D1 共用 pending 时 entry 须 `{kind:'permission'|'custom', requestId, mcpMsgId?, ...}`,`send()` 按事件类型分支解析。**且 A2 只能对 `control_request` 的 `can_use_tool` 武装 `requires_action`,绝不对 assistant-message 里的 `tool_use` 块武装**(否则每个正常工具 turn 假阻塞)——加一条显式测试钉死。
11. **D1 pathspec 用显式文件、不用 `cloud-driver/` 目录**(目录 pathspec 会 sweep 目录下任何未提交残留,违反共享树纪律)。

---

# Workstream A — managed-agents-api 权限控制平面

### A0 — PoC GATE:证明原始 claude 权限 control 线(无生产代码)
- **D**: `managed-agents-api/scenarios/control-wire-gate.mjs`(`RC_E2E_BILL=1` gated)。spawn 真 claude(DEFAULT_ARGV + 候选 flag),发一个强制用工具的 prompt,捕获 stdout 的 `control_request{can_use_tool}` 原样落 `test/fixtures/captured-can-use-tool.json`,再用 `controlResponse(...)` 回写 stdin、断言 `result` 跟上。
- **探针(命中即停)**:① `--permission-prompt-tool stdio` 无 initialize;② 同上 + 最小 `initialize` control_request([protocol.mjs:69](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/protocol.mjs));③ `claude --help` 找真 flag。
- **X**: 写下确切 enabling argv(进 scenario 头 + design doc findings);fixture 存在;control_response 真的 resume。**任何探针都不出 `can_use_tool` → STOP/上报,A1+ 阻塞。**(解决 R1/R2;同时定 control_response 是否需要 `toolUseID`。)
- pathspec: `managed-agents-api/scenarios/control-wire-gate.mjs managed-agents-api/test/fixtures/captured-can-use-tool.json`

### A1 — 出站字段保真修正(纯 translate)
- **D**: [translate.ts:11-12](../../src/neighbors/claude-remote-3rd/managed-agents-api/cloud-driver/translate.ts) 改发 `{type:"agent.tool_use", id:b.id, name:b.name, input:b.input}`(oracle `events.d.ts:311-342`)。`maToClaudeStdin` 对 `user.tool_confirmation` 仍返回 `null`(out-of-band)+ 一行注释(把 A2 提到的 translate 注释一并放这,避免与 A2 重叠提交)。
- **测试**: [translate.test.ts:28-33](../../src/neighbors/claude-remote-3rd/managed-agents-api/test/translate.test.ts) 重写为 `{id,name,input}`(RED 先行)。注:`bridge-driver.test.ts`/`bridge-events.test.ts` 只断言事件 *type*、不碰字段名,既不破也不「修」——别在 exit 里宣称它们验证了字段。
- **X**: 全 MA `bun test` 绿。 pathspec: `managed-agents-api/cloud-driver/translate.ts managed-agents-api/test/translate.test.ts`

### A2 — `Session` 里的 requires_action 状态机
- **D**: [cloud-driver/session.ts](../../src/neighbors/claude-remote-3rd/managed-agents-api/cloud-driver/session.ts) `pump()` 在喂 `claudeToMa` 前检测 `parsed.type==="control_request" && parsed.request?.subtype==="can_use_tool"`(`findControlRequests`),对每个:`emit({type:"agent.tool_use", id:request.tool_use_id, name:request.tool_name, input:request.input, evaluated_permission:"ask"})`,记下 stamped `sevt_` 事件 id,`pending.set(eventId,{requestId, toolUseId, input})`(**3-way map**,R6);批末若 pending 增长 → emit `status_idle{stop_reason:{type:"requires_action", event_ids:[...pending.keys()]}}`。`send()` 加 `case "user.tool_confirmation"`(置于 `maToClaudeStdin` 前,仿 `user.interrupt` 特例):按 `event.tool_use_id` 查 pending,写 `controlResponse(p.requestId, allow ? {behavior:"allow", updatedInput:p.input} : {behavior:"deny", message:event.deny_message ?? "denied"})`(镜像 `tool-mitm.mjs`,默认不带 `toolUseID`);`pending.delete`;仍非空 → 重发 `requires_action{remaining}`;空 → emit `session.status_running`。已解析 id 的重复确认 = no-op(R5 幂等)。
- **测试**: 新 `test/fixtures/fake-claude-tool.mjs`(克隆 `fake-claude.mjs`:魔法 prompt 下先吐 `control_request{can_use_tool}` 再**阻塞等 stdin 的 control_response** 才出 `result`——保证 `watchExit` 不早触发)。新 session.test 用例:① `agent.tool_use{id,name}` → `requires_action{event_ids:[id]}`;② allow → 写 control_response → `status_running` → `status_idle{end_turn}`;③ deny;④ 两 pending 解一个 → `requires_action{remaining}`。
- **X**: 新用例 + 现存 `session.test.ts`/`turn.e2e.test.ts` 绿。 pathspec: `managed-agents-api/cloud-driver/session.ts managed-agents-api/test/session.test.ts managed-agents-api/test/fixtures/fake-claude-tool.mjs`

### A3 — 路由 + spawn flag + SSE gate
- **D**: [server.ts:315](../../src/neighbors/claude-remote-3rd/managed-agents-api/routes/server.ts) allow-list 加 `"user.tool_confirmation"`(`user.custom_tool_result` 由 D1 加);`makeSink`(:222-229)确认 `requires_action` 保持 status `idle` + 注释(R4)。[main.ts:7](../../src/neighbors/claude-remote-3rd/managed-agents-api/main.ts) DEFAULT_ARGV append A0-proven flag。
- **测试**: 扩 `server.errors.test.ts`(接受 `user.tool_confirmation`;未知仍 400)。新 `test/requires-action.e2e.test.ts`(`buildServer`+`fake-claude-tool.mjs` 全 HTTP turn:开 SSE→发 tool prompt→断言 `agent.tool_use`+`requires_action`→POST `user.tool_confirmation`→断言 resume→`GET .../events` history 有 `event_ids`)。**SSE idle-gate 修正**:此测试 + MA driver 不得用 `client.mjs:66 runTurn`(它在任意 `status_idle` 断流),须 gate 在 `status_idle && stop_reason.type !== "requires_action"`。扩 `sdk.e2e.test.ts` 经官方 SDK 发 `user.tool_confirmation`(类型 oracle)。**flag 回归**:`live.smoke.test.ts` 不能 import 副作用的 main.ts——先把 `DEFAULT_ARGV` 抽到无副作用导出模块再共享,或加一条带 flag 的 plain-turn live 用例(修正 #3)。
- **X**: 全 MA `bun test` 绿;`requires-action.e2e` 绿;带 flag 的 plain turn live 绿。 pathspec: `managed-agents-api/routes/server.ts managed-agents-api/main.ts managed-agents-api/test/server.errors.test.ts managed-agents-api/test/requires-action.e2e.test.ts managed-agents-api/test/sdk.e2e.test.ts managed-agents-api/test/live.smoke.test.ts`

---

# Workstream D — custom_tool(客户端实现的工具)全往返

> 依赖 A2 的 requires_action 机器。本地后端的 custom_tool = 注入式 MCP server(`mcp-inject.mjs` 为蓝本):claude 调它 → cloud-driver 把 `tools/call` 路由出去成 `agent.custom_tool_use`+requires_action → 客户端 `user.custom_tool_result` 回来成那次 `mcp_message`/`tools/call` 的 control_response。

### D0 — PoC GATE:证明 `mcp_set_servers`-via-stdin 注册 + 客户端兜底工具线(billed)
- **D**: `managed-agents-api/scenarios/custom-tool-wire-gate.mjs`(`RC_E2E_BILL=1`)。给真 claude(`--print` stream-json)经 **stdin control_request** 发 `mcp_set_servers` 注册一个 sdk-type server(真 payload [l-mcpsdk.json](../../src/neighbors/claude-remote-3rd/ccr-ingress/payloads/l-mcpsdk.json);stdin 控制请求已证可行:`initialize`/`interrupt` 走 stdin,但 `mcp_set_servers` 经 stdin 在 `--print` 下**未证**——这是本 gate 的核心),prompt 强制调它,捕获 `mcp_message`(initialize/tools/list/tools/call)序列落 fixture,证明扮后端应答 `tools/call` 能让 turn 继续。应答器形见 [mcp-inject.mjs](../../src/neighbors/claude-remote-3rd/ccr-ingress/src/capabilities/mcp-inject.mjs)。
- **X**: 写下确切注册 argv/stdin 序列 + 捕获的 `mcp_message`/`tools/call` 信封;**若 `mcp_set_servers`-via-stdin 不被 `--print` claude 接受或工具不被调 → STOP/上报,D1+ 与 C1 custom-tool 断言全阻塞,但 A/B/C-permission 独立交付不受影响(依赖图已隔离 D)。** pathspec: `managed-agents-api/scenarios/custom-tool-wire-gate.mjs managed-agents-api/test/fixtures/captured-mcp-message.json`

### D1 — cloud-driver custom_tool 状态机 + 注册 + 路由
- **D**: Session 扩展(复用 A2 pending 但 **entry 带 kind 判别**,修正 #10):value 改 `{kind:'permission'|'custom', requestId, mcpMsgId?, toolUseId?, input}`。捕获 `mcp_message`/`tools/call` → emit `agent.custom_tool_use{id, name, input}`(id 即客户端回显的 `custom_tool_use_id`,**非** tool_use_id)+ `requires_action{event_ids:[id]}`,按 JSON-RPC `message.id`+`server_name` 关联;`send()` 加 `case "user.custom_tool_result"` → 映射成那次 `mcp_message` 的 control_response。按 D0 findings 在 Session start 时经 stdin 发 `mcp_set_servers` 注册(`SessionOpts`/`main.ts` 加配置;**MA 现无 `--mcp-config` 处理**)。[server.ts:315](../../src/neighbors/claude-remote-3rd/managed-agents-api/routes/server.ts) allow-list 加 `"user.custom_tool_result"`。
- **测试**: `fake-claude-tool.mjs` 增 custom-tool 分支(A2 已建、增量改);新 `custom-tool.e2e.test.ts`。**显式测试**:assistant-message 里普通 `tool_use` 块**不**触发 requires_action(修正 #10)。oracle `events.d.ts:87-113, 1149-1200`。
- **X**: 新 e2e + 全 MA 绿。 pathspec(**显式文件、非目录**,修正 #11): `managed-agents-api/cloud-driver/session.ts managed-agents-api/cloud-driver/translate.ts managed-agents-api/routes/server.ts managed-agents-api/main.ts managed-agents-api/test/custom-tool.e2e.test.ts managed-agents-api/test/fixtures/fake-claude-tool.mjs`

### D2 — acp-adapter 客户端工具子系统(4 件,修正 #9)
- **D**: acp-adapter `src/` 现零 client-tool 代码,D2 实为 4 件:(1)**注册表** `src/driver/client-tools.ts`——把 ACP 暴露的客户端工具(MCP/ACP)收成 registry;(2)**执行器**——MA driver 收 `agent.custom_tool_use` → 查 registry 执行 → 拿 content;(3)**MA agent-create 声明**——建 session 时把工具声明进 MA agent/environment 配置(`core/types.ts` 的 `tools`/`mcp_servers`,现 `unknown[]`、从不接 spawn),让 claude 知道去调;(4)回送 `sendEvents(user.custom_tool_result{custom_tool_use_id, content, is_error})`。无匹配工具 → 返回 `is_error`(不 silent-drop)。
- **测试**: `acp-adapter/test/driver-ma-customtool.test.ts`(stub MA 发 `agent.custom_tool_use` → driver 调 stub executor → `sendEvents(user.custom_tool_result)` + resume)。
- **X**: 新测试绿;现存 acp 全绿。 pathspec: `acp-adapter/src/driver/ acp-adapter/test/driver-ma-customtool.test.ts`

---

# Workstream B — acp-adapter Driver 抽象 + MA driver

## `Driver` 接口(两后端共同满足;修正后)

新 `acp-adapter/src/driver/types.ts`。下游 `driveTurn`/`reduce`/`TurnConnection` 不动。permission 经显式 shim 复用 [permission.ts](../../src/neighbors/claude-remote-3rd/acp-adapter/src/reducer/permission.ts)(不复制 mapping)。

```ts
// resolvePermission 的形状对齐 createCanUseTool 返回的回调(positional),由 B0 的 shim 适配
export type ResolvePermission = (
  toolName: string,
  input: Record<string, unknown>,
  options: { toolUseID: string; signal?: AbortSignal; suggestions?: unknown[] },
) => Promise<CanUseToolResult>;            // {behavior:"allow",updatedInput,...}|{behavior:"deny",message}；cancel 会 throw

export interface RunTurnParams {
  prompt: string; cwd: string; sessionId: string; firstPrompt: boolean;
  resumeSessionAt?: string;                // gap-8 本地;MA 忽略+warn
  abort: AbortController;
  resolvePermission: ResolvePermission;
  onSessionId?: (id: string) => void;
}
export interface Driver {
  runTurn(params: RunTurnParams): AsyncIterable<SdkMessage>;   // 含 synth system/init + 终结 result
  forkSession(sessionId: string, opts: { dir: string; upToMessageId?: string }): Promise<{ sessionId: string }>;
  getSessionMessages(sessionId: string, opts: { dir: string }): Promise<unknown[]>;
}
```

### B0 — 引入 Driver + LocalSdkDriver(纯重构,零行为变化)
- **D**: 新 `src/driver/{types.ts, local-sdk.ts, config.ts}`。**保持** [session.ts](../../src/neighbors/claude-remote-3rd/acp-adapter/src/session.ts) `createSessionManager(connection, sdk: AgentSdk = defaultAgentSdk)` 签名(修正 #1),内部 `const driver = createLocalSdkDriver(sdk)`;把 :258-280 的 `sdk.query`+`tapSessionId` 搬进 `LocalSdkDriver.runTurn`(逐字复刻 arglist:cwd / firstPrompt?sessionId:resume / resumeSessionAt / abortController / canUseTool);`forkSession`/`getSessionMessages`(:189,:206,:341)经 `driver.*` 委派(**只把 fetch 走 driver,`indexTranscript` 留 manager**,修正 #6)。`config.ts`: `backendFromEnv()` 读 `CLAUDE_ACP_BACKEND`(默认 `local`)+ `CLAUDE_ACP_MA_BASE_URL`/`_API_KEY`/`_BETA`(首个 env 读入,R7)。
- **测试**: 全部现存 acp 测试**逐字保持绿**(它们注入 fake `AgentSdk`、看不到 Driver)。加 `test/driver-local.test.ts`。
- **X**: `acp-adapter` `bun test` 全绿、除新增外零测试改动。 pathspec: `acp-adapter/src/driver/ acp-adapter/src/session.ts acp-adapter/src/agent.ts acp-adapter/src/serve.ts acp-adapter/test/driver-local.test.ts`

### B1 — ManagedAgentsDriver:MA SSE → SdkMessage(synth system/init + result)
- **D**: 新 `src/driver/managed-agents.ts` + 纯 `src/driver/ma-translate.ts`(`maEventToSdk`,inverse of cloud-driver translate;类比 `rewind.ts sessionMessageToSdk`)。用 [client.mjs](../../src/neighbors/claude-remote-3rd/managed-agents-api/remote-client/client.mjs) 的 `createSession`/`sendEvents`/`openEventStream`(**不用 `runTurn`**,自写 onEvent 以便 gate `stop_reason.type`)。映射:`agent.message`→assistant text、`agent.thinking`→thinking、`agent.tool_use`→assistant tool_use、`agent.tool_result`→user tool_result、`status_running`→noop、`status_idle{end_turn}`→synth `result`+STOP、`{retries_exhausted}`→`result{error_max_turns}`、`session.error`→`result{is_error}`、`{requires_action}`→B2/D2。
- **测试**: `test/ma-translate.test.ts`(golden,oracle=`reducer/types.ts`+`events.d.ts`);`test/driver-ma.test.ts`(对 in-proc `buildServer`+`fake-claude.mjs`)。 pathspec: `acp-adapter/src/driver/managed-agents.ts acp-adapter/src/driver/ma-translate.ts acp-adapter/test/ma-translate.test.ts acp-adapter/test/driver-ma.test.ts`

### B2 — 出带权限桥(requires_action → permission.ts → user.tool_confirmation)
- **D**: 见 `agent.tool_use{id,name,input}` 后 `status_idle{requires_action,event_ids}`:对每 id 经 **shim** 调 `resolvePermission(toolName, input, {toolUseID:id, suggestions})`(shim 适配 positional 形,修正 #2),`buildPermissionRequest`→ACP `session/request_permission`→`mapPermissionOutcome` 全复用;**接住 cancel throw** → 发 `user.tool_confirmation{result:"deny"}`(修正 #2)。映射 `allow`→`{result:"allow"}`、`deny`→`{result:"deny",deny_message}`;**接住 cancel throw** → 发 `user.tool_confirmation{result:"deny"}` 解阻 child,**再 abort/重抛让 SSE 读循环停、`driveTurn` 收到 cancelled**(不止解阻、要真取消整个 turn,修正 #5)。**fail-closed**:若返回 `updatedInput` 与原 input **深比较**不等(非引用——正常 allow 返回同一引用、不误伤),因 MA 无 `updatedInput` 字段 → **deny + alert**(修正 #7)。`sendEvents(user.tool_confirmation)` 后**继续读同一 SSE**(不 turn-end)。
- **测试**: `test/driver-ma-permission.test.ts`(stub SSE 发 `agent.tool_use`+`requires_action`;真 `createCanUseTool`+fake `connection.requestPermission`;断言 `user.tool_confirmation{result:"allow",tool_use_id}`+resume;另测 updatedInput≠原 → deny)。`permission.test.ts` 保持绿。 pathspec: `acp-adapter/src/driver/managed-agents.ts acp-adapter/test/driver-ma-permission.test.ts`

### B3 — 后端选择 + fork/load over MA + auth
- **D**: `serve.ts`/`agent.ts` 经 `backendFromEnv()` 选 driver(`agent.ts:28-30 authenticate` 保持 no-op,注释 MA creds 来自 env,R8)。`managed-agents.ts`: `getSessionMessages`(MA `GET .../events` history → `rewind.ts` 期望的 `SessionMessage[]`);`forkSession` → `throw invalidParams("fork not supported on managed-agents backend")`(MA 无 fork)。`config.ts`: `managed-agents` 缺 base/key 构造即抛。
- **测试**: `test/driver-ma-select.test.ts`;loadSession-over-MA replay。 全 acp 绿、local 仍默认。 pathspec: `acp-adapter/src/serve.ts acp-adapter/src/agent.ts acp-adapter/src/driver/ acp-adapter/test/driver-ma-select.test.ts`

---

# Workstream C — 集成 + 收尾

### C1 — 3 层本地栈 E2E(会捉到原 gap 的那条测试)
- **D**: `acp-adapter/test/ma-e2e.test.ts`:`TestAcpClient`([test/acp-client.ts](../../src/neighbors/claude-remote-3rd/acp-adapter/test/acp-client.ts),独立 JSON-RPC oracle)`env:{CLAUDE_ACP_BACKEND:"managed-agents", CLAUDE_ACP_MA_BASE_URL:<local>}` → 起本地 `managed-agents-api`(`fake-claude-tool.mjs`,含 custom-tool 分支)→ 驱动一个 tool-using + custom-tool turn,跑完整 permission + custom_tool 往返。断言:`tool_call`(pending)→`tool_call_update`(completed);恰一条 `session/request_permission`;deny 跑出 denied result;custom_tool 经客户端 executor 回填;无 `malformedStdoutLines`(stdout 污染 guard)。
- **live 分支**(`CCM_LIVE=1`/`RC_E2E_BILL=1`):换真 claude(A0/D0 flag),真 3 协议深推理。CI 只 gate 确定性 fake;live 我本地跑(已授权)。
- **X**: 确定性 `ma-e2e.test.ts` CI 绿;live 分支本地绿。 pathspec: `acp-adapter/test/ma-e2e.test.ts acp-adapter/scenarios/`

### C2 — docs 收尾(un-defer Form C;活文档纪律)
- [acp-adapter/docs/plan.md](../../src/neighbors/claude-remote-3rd/acp-adapter/docs/plan.md): Drivers「deferred」→ 已实现(B/D),记 signature 调和(共享 `ResolvePermission`/shim)。
- [managed-agents-and-acp.md](../../src/neighbors/claude-remote-3rd/acp-adapter/docs/managed-agents-and-acp.md): **编辑时重新 grep** `../../sessions/` → `../../managed-agents-api/`(修正 #5,别信行号);Form C 段标记 realized,指向 `src/driver/managed-agents.ts` + cloud-driver 状态机。
- [2026-06-24-ma-local-backend-design.md](../../src/neighbors/claude-remote-3rd/managed-agents-api/docs/2026-06-24-ma-local-backend-design.md): §2 out-of-scope 去掉 `tool_confirmation`/custom tools(现已实现),§ line 113 requires_action 注记更新为 A0-proven flag + `agent.tool_use` 是 `{id,name}`。
- 顶层 [README.md](../../src/neighbors/claude-remote-3rd/README.md)(cloud-driver 现承载权限/custom-tool 控制平面)、[ROADMAP.md](../../src/neighbors/claude-remote-3rd/ROADMAP.md)(Form C 收尾条目)。无 ARCHITECTURE.md,架构 delta 折进 README。
- **X**: `../../sessions/` 链接清零;Form C 标 done;out-of-scope 改正;link-check grep 干净。 pathspec: 上述 5 文档。

---

## 验证(端到端)

1. 各 workstream 自测:`cd managed-agents-api && bun test`;`cd acp-adapter && bun test`(全绿,含新 requires-action/custom-tool/driver 套件)。
2. **PoC gate(billed,我跑)**:`RC_E2E_BILL=1 bun scenarios/control-wire-gate.mjs` 与 `custom-tool-wire-gate.mjs` 各打印真 `can_use_tool`/`mcp_message` 信封并成功 resume。
3. **3 层 E2E**:`cd acp-adapter && bun test test/ma-e2e.test.ts`(确定性);`CCM_LIVE=1 RC_E2E_BILL=1 bun test test/ma-e2e.test.ts`(真 claude,我跑)——这是原本缺失、会捉到 gap 的跨接缝测试。
4. 每阶段:对抗复审(发现+修复方案都过),**闭环回到同一复审者确认**,再全仓收尾(docs/记忆/接缝对账)。

## 风险

- **R1/D0 wire 未决**:A0/D0 是硬 gate,失败即上报、不向下假设。
- **fork over MA 不支持**:B3 明确抛错,非静默。
- **usage 保真不对称**:本地 MA 后端无 `span.*`,usage 经本地栈是 synth/零、经云 MA 才真;C1 断言形状非 token 数(R9)。
- **custom_tool 注入面**:D 给 claude 注入 MCP server 改变 spawn 配置,须确保不扰动 plain/permission turn(D1 加隔离测试)。
