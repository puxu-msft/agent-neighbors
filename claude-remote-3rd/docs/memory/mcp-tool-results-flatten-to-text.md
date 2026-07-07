# MCP 工具结果被桥拍平成文本(native resource_link 只能靠 Anthropic server tool)

**发现(2026-07-08,真 claude via Agent SDK,PoC `dab7c06`)**:Claude Code 的 MCP→Anthropic 桥会把**任何 MCP 工具结果里非 text/image 的内容块拍平成文本**,再进 SDK 流 —— 无论是进程内 `createSdkMcpServer` 自建工具,还是外部 MCP server,都逃不掉。格式固定:

- `resource_link {uri,name}` → `text: "[Resource link: <name>] <uri>"`
- `resource {uri,text}` → `text: "[Resource from <server> at <uri>] <text>"`
- `text` → 原样

消息级 `tool_use_result` 里也是这份拍平文本(不是结构化)。

**含义**:reducer 对任何 MCP 工具**只会看到文本**。native ACP `resource_link`(或其他富块)**经 MCP 够不到** —— 唯一能吐 native `web_search_result` 的是 Anthropic 第一方的 `web_search` **SERVER tool**(不走 MCP 桥,但 Agent SDK `query()` 默认不 provision 它、且 Anthropic 计费)。

**据此的决策**:web_search 工具特性(设计见 `acp-adapter/docs/web-search-tool-design.md` §3)交付 **markdown 文本**(客户端渲染可点链接),而非追 resource_link;reducer 里既有的 `web_search_result → resource_link` mapping **保持 dormant**,留给将来真 provision Anthropic server tool 的路径。

**校验刻度**:观察于 CC build 2.1.186;拍平是该桥的属性、非永恒不变,CC 大版本跳动时重验(但我们发文本,天然抗漂移)。golden 见 `acp-adapter/exp/websearch-poc/probe.sdk.jsonl`。

相关:[[long-lived-query-shipped-and-r1]](同为对真 claude 的判别式核验产物)。
