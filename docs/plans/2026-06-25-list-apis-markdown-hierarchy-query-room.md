# Plan: list 系列接口 markdown 层级化 + list_room_members → query_room

## Context

两件事:

1. **格式增强** — `list` / `list_rooms` / `query_room`(原 `list_room_members`) / `query` 的返回当前是扁平的「区块头：\n- 行」纯文本。这些输出会被注入 agent 上下文,层级不清。改为 **markdown 层级格式**(`##`/`###` 标题 + 嵌套列表 + 行内 `**粗体**`/`` `代码` ``/`_斜体_`),让态势概览一眼能扫出结构。

2. **重命名** — `list_room_members` → `query_room`。该工具读的是房间**全员**成员集(`room:<rid>:members` SET,非在线过滤),本就是「查全员名册」语义,叫 `query_room` 更贴切、与 `query`(消息历史)/`list_rooms`(目录)区分。**顺带**给每个成员标注在线/离线态(复用 `aliveStateBySid`,与锁/同伴区块同口径)——填上用户最初指出的「list 只看在线、看不到房间全员」缺口。

已确认设计决策:层级风格=**标题+嵌套列表**;覆盖范围=**list/list_rooms/query_room/query**(deliverBatch 推送格式不动);query_room **标注存活态**。

并发约束:本仓库多会话共享一个工作树。开工前 `send` 预告要碰 `lib/messages.mjs` + `mcp/intercom-server.impl.mjs` 并确认零重叠(当前所有 peer 均空闲、无人碰这两文件)。

## 目标 markdown 骨架

每次调用一个 `## <标题> · <MM-DD HH:MM:SS>` 顶层标题;`list` 内部多区块用 `###` 子标题。

```
## 态势概览 · 06-25 13:28:52

### 在线同伴
- **teal-ibis** — 完成 send 回执 _(01:25)_
- **azure-puma** — 空闲

### 待处理消息
未读私信 2 · 未读房间 1（1 条期待回应）
- [#a1b2 jade-owl→你 · 5m] …

### 活动资源锁
- `src/auth` ← holder (ONLINE；改登录)　订阅者:teal-ibis

### 我的房间
- **#general** — 描述 · 成员 5
```

- `query_room`: `## #dev 成员 · <time>` + `- amber-fox (在线)` / `- jade-owl (离线)`
- `list_rooms`: `## 聊天室 · <time>` + `- **#dev** — 开发 · 成员 2 [我在内]`
- `query`: `## 消息历史 · <time>` + 每条仍用既有 `queryLine`(`[#ref from→to · label ↩#reply] body`)作列表项 + 页脚。**保留行格式**(它是契约式骨架),只加层级标题包裹。

## 实现

### A. 格式层 — `plugins/intercom/lib/messages.mjs`(唯一文本源)

所有改动落在装配函数 + 行 helper,沿用既有 Eta `compilePair`/`renderBlock` 与 `{zh,en:null}` 双语机制(只改 zh):

- **新增 markdown 标题 helper**:`sectionHeading(title, now)` → `## <title> · <stamp>`;`subHeading(title)` → `### <title>`。替代散落的 `currentTimeAnchor` 前缀 + `listSectionHeads` 的「头：」式区块头。`currentTimeAnchor` 仍保留给 deliver(不动)。
- **`listBlock`** ([messages.mjs:122](plugins/intercom/lib/messages.mjs#L122)):顶层 `## 态势概览 · time`;四区块改 `### <名>` 子标题。行 helper 更新:
  - `listPeerRow` → `- **${alias}** — ${text}${label? ` _(${label})_`:''}`
  - `myRoomRow` → `- **#${rid}**${closed?'（已解散）':''} — ${desc} · 成员 ${count}`
  - `pendingSummaryLine` → 用 ` · ` 连接(分隔符美化,可选)
  - `lockListRow` → 资源名加 `` ` `` 包裹:`- \`${resource}\` ← ${holder}（${state}…）`
- **`roomsBlock`** ([messages.mjs:274](plugins/intercom/lib/messages.mjs#L274)) + `roomsRow`:`## 聊天室 · time` + `- **#${rid}** — …`。
- **`roomMembersBlock`** ([messages.mjs:279](plugins/intercom/lib/messages.mjs#L279)):`## #${rid} 成员 · time`;成员行接收 `{alias, alive}`,渲染 `- ${alias} (${alive?'在线':'离线'})`。
- **`queryBlock`** ([messages.mjs:167](plugins/intercom/lib/messages.mjs#L167)):`QUERY_TPL` 加 `## 消息历史 · time` 标题(anchor 已含 time,改成标题形式);`queryLine` **不动**。

### B. 重命名 `list_room_members` → `query_room`

- **`mcp/intercom-server.impl.mjs`**(4 处):handler 方法 `list_room_members`→`query_room`、`registerTool('list_room_members'…)`→`'query_room'`、call site。query_room handler 内对每个 sid 调 `aliveStateBySid(s)` 得存活态,传 `{alias, alive}` 给 `roomMembersBlock`([impl.mjs:346-355](plugins/intercom/mcp/intercom-server.impl.mjs#L346-L355))。`aliveStateBySid` 已从 `lib/heartbeat.mjs` 可用(locks.mjs 已用)。
- **`lib/messages.mjs`**:`descListRoomMembers`→`descQueryRoom`(导出名 + impl.mjs 的 import 同步);desc summary 文案更新为「查某房间全员名册(标注在线/离线)」;`noRoomMembers`/`ROOM_MEMBERS_TPL`/`roomMembersBlock` 是「成员渲染」概念、**不**含工具名,保留原名。
- **能力门** `skills/intercom-coordination/SKILL.md`:`allowed-tools:` 里 `mcp__plugin_intercom_chat__list_room_members`→`…query_room`。**`plugin-assets.test.mjs:44` 强制此白名单 === handlers 键集**,必须同步否则红。
- **测试**:`tests/room.test.mjs`(5 处:handler 调用 + 测试名串)、`tests/mcp-server.test.mjs`(1 处)改 `query_room`。

### C. 更新测试断言到新 markdown 骨架(非 byte-pin、钉新结构)

`tests/server-outputs.test.mjs` 现钉旧「头：」式 + 旧锁行:
- `/在线同伴：/`→`/### 在线同伴/`;`/活动资源锁：/`→`/### 活动资源锁/`(line 72/74/156/161)
- 锁行 `/^- src\/auth ← amber-fox/`→`/^- \`src\/auth\` ← amber-fox/`(line 162/167,资源加了反引号)
- peer 行 `startsWith('- ')`(line 80)仍成立(alias 变 `**…**`,`includes` 仍命中)
- query 行断言(line 107/108)`queryLine` 不动 → **无需改**

`tests/room.test.mjs` 的 `query_room` 断言加存活态:`/amber-fox \(在线\)/` 之类。遵循 [[tests-behavior-not-template-text]]:只钉结构骨架(`### 头`、`- ` 行首、`(在线)`/`(离线)` 标注、`## 标题`),**不**对整段模板做全字节断言——文案可自由改。

### D. 活文档回写(完成即做,CLAUDE.md 硬规则)

- `README.md` / `docs/ARCHITECTURE.md` / `docs/ACCEPTANCE.md`(3) / `skills/intercom-coordination/references/rooms.md`:`list_room_members`→`query_room`,并补「标注在线/离线」语义。
- `docs/archive/` 两文件(`channel-centric-architecture-design.md` 6 处、`specs/2026-06-25-alias-takeover-design.md` 1 处):**归档策略=保留正文不重写**,描述的是历史状态,不动。

## 验证

1. `cd plugins/intercom && bun test`(全套;按 [[storage-1b-carried-followups]] 在 plugins/intercom 下用 `bun test` 而非 `node --test`)——重点 `room.test`/`server-outputs.test`/`plugin-assets.test`/`messages-bilingual.test` 绿。
2. 手验渲染:临时设测试 namespace(`CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE=test-md-fmt`,按 [[redis-test-namespace-isolation]] 事后清),起会话调 `list`/`query_room`/`list_rooms`/`query` 看 markdown 层级与存活态标注。
3. **改完对该符号 grep 仓库根**(`grep -rn list_room_members . | grep -v node_modules`):应只剩 `docs/archive/` 历史引用,无遗漏(按 [[rename-grep-all-surfaces]] 全类型逐 hit triage)。
4. 完成前派**独立对抗 subagent 复审**(格式骨架是否一致、rename 是否漏面、存活态口径是否与锁区块一致、测试是否退化成 byte-pin)——按 [[review-on-completion]] 无条件执行。

## 提交(每阶段落绿即提交,fine-grained pathspec)

- `feat: query_room rename + 成员存活态标注`(B+C-room+D-rename 部分)
- `feat: list 系列 markdown 层级格式`(A+C-server-outputs)
- 或合并为按文件 pathspec 的两提交;**绝不** `git add -A`(共享树,按 [[git-fine-grained-staging]])。
