# 计划:把 `send` 工具公开入参 `body` 改名为 `message`

## Context(为何做)

VSCode 扩展(`webview/index.js`)对一切 `mcp__*` 工具用通用渲染器 `_1e`,它写死 `renderInput(){return null}` ——抹掉 IN 行,只在 header 经 `PLt(入参)` 显示一条**行内摘要**。`PLt` 只从入参里按白名单 `DLt=["query","message","channel","repo","url","path","title","search","text"]` 挑第一个命中的字符串。

intercom 的 `send` 入参叫 `body`/`to`——**都不在 `DLt`**,故 `send` 的工具卡片 header 摘要**一片空,发送内容完全不露**。把入参 `body` 改名为 **`message`**(`DLt` 第二项),扩展就会在 `Chat [send] <消息前 40 字…>` 显示发送内容。**零额外上下文成本**:header 是从已在上下文的入参派生的纯 UI chrome,不写进对话。旁证:`status`(参数 `text`)、`query`(参数 `channel`)早因命中 `DLt` 而有 header 摘要——只有 `send` 用 `body` 而瞎,改名使其与姊妹工具一致。

详见已提交报告 [exp/claude-vsc-ext/reports/tool-call-rendering.md](../../src/neighbors/exp/claude-vsc-ext/reports/tool-call-rendering.md)。

## 范围决策(核心取舍)

**只把「公开工具入参」改名为 `message`;内部消息记录字段 `m.body` 与 `sendMessage({body})` 函数签名一律不动。**

理由:`m.body` 是**所有**消息记录(私信/广播/房间/presence)的通用「正文」字段,被 deliver/query/room/render/reply 共用;把它改成 `message` 是为迎合一个 UI 关键词而污染整个存储/渲染层的领域词汇。`PLt` 只读**工具入参的 schema key**,所以达成目标只需也只该改边界那一个 key。映射点收口在 handler 一处。

**关键接缝**:`handlers.send(a)`(`mcp/intercom-server.impl.mjs:187-191`)现在是 `return sendMessage({ ...a, from, fromSid: sid })`——整体 spread `a`,靠「公开 key == sendMessage 参数名」隐式接线。改名后**必须在此显式把 `message`→`body` 映射**,否则 spread 把 `message` 传进只解构 `body` 的 `sendMessage` → 内容丢成空串。这是唯一的 A↔B 接缝。

## 改动清单(A 类:公开入参,全部经独立复扫交叉验证)

### 1. 代码(3 处功能点)
- `plugins/intercom/mcp/intercom-server.impl.mjs:420` — `inputSchema` 字段 key `body: z.string().describe(dSend.params.body)` → `message: z.string().describe(dSend.params.message)`。
- `plugins/intercom/mcp/intercom-server.impl.mjs:187-191` — handler `send(a)` 解构出 `message` 并映射:`const { message, ...rest } = a; return sendMessage({ ...rest, body: message, from, fromSid: sid })`。
- `plugins/intercom/lib/messages.mjs:50` — `descSend().params` 的对象 key `body` → `message`(描述文案 `'消息正文。'` 不变;此 key 被测试按 schema 对齐断言)。

### 2. agent 面文案(live)
- `plugins/intercom/lib/messages.mjs:74` — `channelInstructions()` 里 `body=内容` → `message=内容`(channel server 给同伴看的 server instructions)。

### 3. 测试(A 类:走 handler/schema 传入参,改名即断,必须同步)
- `plugins/intercom/tests/mcp-server.test.mjs` — 所有 `handlers.send({ to, body })` 的 `body:`→`message:`(约 68/76/85/97/106/112/117/124/126/129/130/137/154/155/157/164/165/289/295),**含 :308 的真实 wire 调用** `client.callTool({ name:'send', arguments:{ to, body } })`。
- `plugins/intercom/tests/request-reply.test.mjs` — `handlers.send({...body...})`(62/73/76/78/85/95/113/123)。
- `plugins/intercom/tests/server-outputs.test.mjs` — `handlers.send({...body...})`(178/181/186/194/195/200/204);**注意 :174 是内部 `sendMessage({body})` = B 类,保留**。
- `plugins/intercom/tests/messages-bilingual.test.mjs:61` — 参数键集断言 `['to','body',...]` → `['to','message',...]`(line 69 `deepEqual(Object.keys(d.params)…)` 对齐 inputSchema)。

> B 类测试保持 `body`(直接调内部 `sendMessage({body})`):`project-room` / `room` / `send-wake-default` / `integration-two-sessions` / `server-outputs.test.mjs:174` 及一切断言 `m.body`/`rows[0].body` 的 fixture。改这些会改错对象。

### 4. 文档面(live,A 类:文档化 `send({...body...})` 用法)
- `docs/ARCHITECTURE.md:118` — `send` 工具行 `body 默认不限` → `message 默认不限`。
- `docs/SUBAGENT.md:101` 与 `plugins/intercom/skills/intercom-coordination/references/subagent-coexistence.md:16` — "send 的 body 末尾注明" → "send 的 message 末尾注明"。
- `plugins/intercom/skills/intercom-coordination/SKILL.md:24` — `send({ …, body: "<内容>" })` → `message`。
- `plugins/intercom/skills/intercom-coordination/references/rooms.md:27` — `send({ to:"#<房名>", body })` → `message`。
- `plugins/intercom/commands/intercom.md:13` — `send({ from, to, body })` → `message`。
- `README.md:99` — `MESSAGE_MAX_CHARS` 行 "单条消息 body 字符上限" → "单条消息正文字符上限"(去掉歧义 token `body`,语义不变)。

### 5. 生成物 / 死文件(收尾一致性,非 live 路径)
- `docs/messages-examples.md`(自动生成)+ 其源 `plugins/intercom/lib/messages_zh.mjs:52`(经复扫确认**仅** `scripts/gen_example_messages.mjs` 引用、非 live、非测试依赖):其 `channelInstructions` 副本含 `body=内容`。为不留「说 body」的文档:把 messages_zh.mjs:52 同改 `message=内容` 并重跑 `gen_example_messages.mjs` 重新生成 examples。若生成器因旧 `plugins/neighbors/` 路径残留跑不通,则就地手改 examples 那一行并记一句 TODO(生成器路径过时),不阻塞主改动。

## 不碰(明确排除)
- 内部记录字段 `m.body`、`sendMessage({body})` 签名与 `row.body`(send-core)、deliverLine/queryLine 的 `body` 参数、模板 `r.body`/`it.body`、`body: m.body` 渲染(impl:226/302)、lock 唤醒 `sendMessage({...body})`(impl:133/152)。
- C 类历史:`docs/archive/**`、`CHANGELOG.md`、`docs/ACCEPTANCE.md`、`docs/memory/*` 里旧 `neighbors_send`/`reply` 的引用。
- `plugin-assets.test.mjs`(只快照工具**名**、不碰 inputSchema,复扫确认不受影响)。

## 验证
1. **全套测试绿**:`cd plugins/intercom && bun test`(预期与改前同数全 pass;重点看 `mcp-server` / `request-reply` / `server-outputs` / `messages-bilingual` 四套)。
2. **行为核验**(不只测模板文本):确认 `handlers.send({ to:'broadcast', message:'hi' })` 正常发出且回执含 id;`handlers.send({ to:'broadcast', body:'hi' })`(旧 key)现因缺必填 `message` 被 zod 拒(或内容为空)——证明边界已切换。wire 层 `mcp-server.test.mjs:308` 的 `callTool` 改 `message` 后仍通。
3. **PLt 摘要逻辑核验**(静态):`message` 是 `DLt` 第二项,`send` 入参除 `to`(不在 DLt)外含 `message` → `PLt` 返 `ZXe(message,40)`。无法在此运行期截图,但逻辑确定;实机可在 VSCode 发一条 `send` 看 header 是否显示 `Chat [send] <消息…>`。
4. **改名全覆盖自检**:收尾对 `send`+`body` 组合在仓库根 `.` 全类型再 grep 一遍,逐 hit 确认剩余 `body` 均为 B 类(内部字段)或 C 类(历史),无遗漏的 A 类入参面。
5. **独立对抗复审**:实现后派 subagent 复审「是否只动了公开入参、内部字段零误伤、handler 映射正确无空串、四套测试断言改对对象」。

## 落地纪律
- 按阶段 pathspec 提交(代码+测试一组、文档一组),`git add -- <精确路径>`,提交前 `git diff --cached --name-status` 验暂存集纯净(不扫入同伴在 `exp/ccr` 的 WIP)。
- conventional commits,如 `feat(send): 入参 body 改名 message(露出 VSCode header 摘要)`。
