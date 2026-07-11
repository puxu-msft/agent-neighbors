---
name: vscode-mcp-toolcall-rendering
description: "VSCode 扩展只渲染 MCP 工具卡片的 OUT(结果)、IN(入参)行写死抹掉;入参命名按 DLt 白名单才在 header 露摘要;真 IN/OUT 双栏插件不可达"
metadata:
  node_type: memory
  type: reference
  originSessionId: 8d6a333f-0c59-4f0e-8299-7ce656fe4a0c
---

Claude VSCode 扩展(`~/.vscode-server/extensions/anthropic.claude-code-<ver>/webview/index.js`)对工具卡片用**逐工具的渲染器类**。基类 `dn` 把卡片渲两行——`renderInput`→字面标签 `"IN"`(工具**入参**)、`renderOutput`→字面 `"OUT"`(工具**结果**),都可点开看全文。但**分派按工具名前缀**:`registry.find(name)` 命中内置专属渲染器(Bash/Agent/Read…)→ 否则 `mcp__claude-in-chrome__*` 走 chrome 渲染器 → **一切 `mcp__*` 走通用 MCP 渲染器 `_1e`** → 其余 fallback `L1e`。**命门:`_1e` 写死 `renderInput(){ return null }`——抹掉 IN 行,MCP 工具卡片只剩 OUT。** 而内置 `SendMessage`(无专属渲染器)落 `L1e`(继承完整 `dn`、不覆盖)→ **IN+OUT 双栏齐全**。判定纯凭 `mcp__` 前缀、发生在读返回值之前 → **插件拿不到 IN 栏**(逃不掉 `mcp__plugin_…` 前缀、又无法注册专属渲染器);真双栏只能改 CC 客户端(对 Anthropic 的 FR)。

⚠️ 术语反直觉:扩展的 `IN`=入参、`OUT`=结果。对「发消息」工具,你撰写的内容(入参)被标 **IN**、回执(结果)被标 **OUT**——和「OUT=发出」的直觉相反。

`_1e` 仅在 header 经 `PLt(入参)` 显示一条**行内摘要**:从入参里按白名单 `DLt=["query","message","channel","repo","url","path","title","search","text"]` 挑**第一个命中**的字符串(channel→`#x`、url→hostname、余者截 40 字)。**实用后果**:intercom 工具入参**命名落在该白名单里才会在 header 露内容**——`status` 的 `text`、`query` 的 `channel` 早已命中;`send` 原入参叫 `body`(不在表)故 header 一片空,**故 2026-06 把 send 公开入参 `body` 改名 `message`**(命中 → 卡片显示 `Chat [send] <消息…>`),内部记录字段仍 `m.body`、只在 handler 边界映射 `message`→`body`。**给后续工具设计者:新增 MCP 工具入参优先用 DLt 里的名字**。

标识符(`dn`/`_1e`/`L1e`/`PLt`/`DLt`)是压缩产物、跨版本会变;结论(按 `mcp__` 前缀抹 IN、DLt header 摘要)预计稳定。完整机制 + 代码引用 + 复现命令见 [exp/claude-vsc-ext/reports/tool-call-rendering.md];接口理由记于 ARCHITECTURE §7。关联改名纪律 skill `.claude/skills/intercom-sweep`（改名/删符号后全仓全类型 grep 逐 hit triage）、知识路由 [[knowledge-routing-docs-vs-memory]]。
