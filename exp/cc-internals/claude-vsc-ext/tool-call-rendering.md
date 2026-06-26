# Claude VSCode 扩展:tool-call 的 IN/OUT 渲染机制

> 调查动机:intercom 的 `send` 等 MCP 工具调用在 VSCode 聊天面板里**只渲染出一栏(OUT)**,而内置 `SendMessage` 工具调用**同时有 IN / OUT 两栏可点开查看**。本报告定位了差异的根因——它是**扩展客户端按工具名前缀写死的渲染分支**,与 MCP server 返回什么内容无关,故 intercom 作为 MCP 插件**结构性无法**复刻该双栏卡片。

## 结论(TL;DR)

- 扩展用**逐工具的渲染器类**渲染每个 tool call;基类 `dn` 把卡片渲成两行:`renderInput`→标签字面 **`"IN"`**(工具入参)、`renderOutput`→标签字面 **`"OUT"`**(工具结果),两行都可点开看全文。
- **一切 `mcp__*` 工具**(含 `mcp__plugin_intercom_chat__send`)走通用 MCP 渲染器 `_1e`,它**无条件 `renderInput(){ return null }`**——**IN 行被写死抹掉**,只剩 OUT。
- **`SendMessage`**(内置工具、无专属渲染器)落 fallback 渲染器 `L1e`,它**不覆盖** `renderInput` → 继承基类 `dn` → **IN + OUT 双栏齐全**。
- 判定纯凭 `mcp__` 前缀,发生在读取我们任何返回值**之前**。插件**没有任何字段 / 参数命名 / 结果结构**能翻开 IN 栏。要双栏只能:① 是内置工具,或 ② 注册了专属渲染器——而渲染器 registry 是内置工具名表,**插件无法注册**。
- 故「像 SendMessage 那样的 IN/OUT 双栏 tool-call 卡片」对 intercom **不可达**,除非 Claude Code 改这个客户端渲染分支(对 Anthropic 的 feature request,非本仓库可改)。

> ⚠️ 术语映射,免混淆:扩展的标签是**字面**的 `IN`/`OUT`,语义是 `IN = 工具入参`、`OUT = 工具结果`。对一个「发消息」工具而言:你撰写的 `to`/`body`(发出去的内容)被标成 **IN**,delivery 回执 / 对端回复被标成 **OUT**。直觉里「OUT=发出」在这套 UI 里恰好反过来——`OUT` 是工具的输出(结果)。

## 调查环境

- 扩展:`~/.vscode-server/extensions/anthropic.claude-code-2.1.181-linux-x64`(同机另装 2.1.177/178/179、win32 侧 2.1.177–181;以最新 2.1.181 为准)。
- 渲染代码在 `webview/index.js`(约 2.2 MB,esbuild 压缩单文件)。所有标识符为压缩后名字(`dn`/`_1e`/`L1e`/`PLt`…),下文引用即该文件内字面。
- 非渲染逻辑(MCP 桥接等)在 `extension.js`;本次只关心 webview 的卡片渲染。

## 渲染管线(自顶向下)

### 1. 基类渲染器 `class dn`——双栏 IN/OUT 的源头

```js
class dn {
  hidden = !1;
  header(e, t) { /* 默认:只显示 this.name */ }
  body(e, t, i, n) {
    let o = this.renderInput(e, t);   // IN 行
    let r = this.renderOutput(e, i, t); // OUT 行
    let s = this.toolDescription(t);
    return <Fragment>
      {s && <kr>{s}</kr>}
      {(o || r) && <div class=toolBody><div class=toolBodyGrid>{o}{r}</div></div>}
    </Fragment>;
  }
  renderInput(e, t) {              // t = 工具入参对象
    if (t && Object.keys(t).length > 0) {
      let i = JSON.stringify(t, null, 2);
      let n = hP(i) ? () => e.fileOpener.openContent(i, `${this.name} tool input`, !1) : void 0;
      return <div class=toolBodyRow>
        <div class=toolBodyRowLabel>IN</div>     {/* ← 字面 "IN" */}
        <div class=toolBodyRowContent onClick={n} ...><pre>{i}</pre></div>
      </div>;
    }
    return null;
  }
  renderOutput(e, t, i) {          // t = 工具结果
    if (t && Object.keys(t).length > 0) {
      let n = this.toOutputContent(t);
      let o = n && hP(n) ? () => e.fileOpener.openContent(n, `${this.name} tool output`, !1) : void 0;
      let r = new sf(t);
      return <div class=toolBodyRow>
        <div class=toolBodyRowLabel>OUT</div>    {/* ← 字面 "OUT" */}
        <div class=toolBodyRowContent onClick={o} ...>{e.renderContent(r)}</div>
      </div>;
    }
    return null;
  }
}
```

要点:
- 标签字符串就是 `"IN"` / `"OUT"`,各占一行(`toolBodyGrid` 两栏布局)。
- 「可点击查看」= `onClick` 回调,内容够大(`hP(i)` 判定)时调 `fileOpener.openContent(...)` 在独立视图打开,标题分别为 `${name} tool input` / `${name} tool output`。
- 任何 `extends dn` 且**不覆盖** `renderInput`/`renderOutput` 的工具,只要入参/结果非空就**两栏都渲**。

### 2. 渲染器分派——按工具名选类

注册表在 `function k0(e, t)` 内构造一组渲染器实例(每个带 `name="..."`),再按当前工具名 `n` 选择:

```js
let o = registry.find(r => r.name === n);  // 1) 内置工具有专属渲染器:Bash/Agent/Read/Grep/Skill/WebFetch/…
if (o) return o;
if (K5e(e)) return new xJ(e);   // 2) K5e: startsWith("mcp__claude-in-chrome__")  → Chrome 专用渲染器
if (vK(e))  return new _1e(e);   // 3) vK:  startsWith("mcp__")  → 通用 MCP 渲染器  ← intercom send 落这里
return new L1e(e);               // 4) fallback:内置工具但无专属渲染器  ← SendMessage 落这里
```

辅助:
```js
var g1e = "mcp__";
function vK(e)  { return e.startsWith(g1e) }                       // 是 MCP 工具?
function NLt(e) { return e.slice(5).split("__")[0] || "" }          // 取 server 名
function ALt(e) { return e.slice(5).split("__").slice(1).join("__") } // 取 tool 名
```

已枚举的**专属渲染器类**(`extends dn`,`registry.find` 命中这些):
`AgentOutputTool` `TaskOutput` `Bash` `Read` `Glob` `Grep` `PowerShell` `REPL` `SandboxNetworkAccess` `Search` `Skill` `Agent` `TodoWrite` `ToolSearch` `WebFetch` `WebSearch` `AskUserQuestion`(`gJ`,`name=A4`)。
**没有 `SendMessage` 渲染器** → 它走第 4 步 fallback。

### 3. 两个决定性的渲染器类

```js
// 通用 MCP 渲染器:一切 mcp__* 工具(含 intercom 的 send/list/query/lock/…)
class _1e extends dn {
  constructor(e) {
    super();
    this.name = e;
    this.serverName = NLt(e);                  // "plugin_intercom_chat"
    this.toolName = ALt(e);                     // "send"
    this.humanizedServerName = RLt(this.serverName); // 词首大写美化
  }
  header(e, t) {
    let i = PLt(t);                             // 从入参挑一条做行内摘要(见下)
    return <Fragment>
      <span class=toolNameText>{this.humanizedServerName} [{this.toolName}]</span>
      {i && <span class=toolNameTextSecondary>{i}</span>}
    </Fragment>;
  }
  renderInput() { return null }                 // ★ IN 行被写死抹掉 → 只剩 OUT
}

// fallback:内置工具无专属渲染器(SendMessage 即此)
class L1e extends dn {
  constructor(e) { super(); this.name = e }     // 只设 name,不覆盖 renderInput/renderOutput
}                                               // → 继承基类 dn → IN + OUT 双栏齐全
```

`AskUserQuestion`(`gJ`)、`WebFetch`(`I1e`)同样 `renderInput(){return null}`——可见「入参塞进 header、不要 IN 行」是扩展对特定工具的**刻意**选择,`_1e` 把这条规则套到了**全体 MCP 工具**。

### 4. `PLt`——MCP 工具的 header 行内摘要(目前对 send 为空)

```js
var DLt = ["query", "message", "channel", "repo", "url", "path", "title", "search", "text"];
function PLt(e) {                 // e = 工具入参
  for (let t of DLt) {
    let i = e[t];
    if (typeof i !== "string" || !i) continue;
    if (t === "channel") return `#${i}`;
    if (t === "url") try { return new URL(i).hostname } catch { return ZXe(i, 30) }
    return ZXe(i, 40);            // 截断到 40 字 + …
  }
  return null;
}
function ZXe(e, t) { return e.length > t ? e.slice(0, t) + "…" : e }
```

`PLt` 在 `_1e.header` 里被调,从入参里按 `DLt` 关键词挑**第一个命中**的字符串做摘要,显示在 `服务名 [工具名] <摘要>` 的 `<摘要>` 位。
**intercom `send` 的入参是 `to` / `body` / `wake` 等——没有一个在 `DLt` 里**,故当前 header 摘要位**一片空**(连发出的内容都不露)。

## 为什么 `send` 只有 OUT——逐步归因

1. 工具名 `mcp__plugin_intercom_chat__send`,`registry.find(r=>r.name===n)` 无命中(无专属渲染器)。
2. `K5e`(chrome 前缀)false;`vK`(`mcp__` 前缀)**true** → `return new _1e(e)`。
3. `_1e.renderInput()` 恒 `return null` → `dn.body` 里 `o`(IN 行)为 null。
4. 仅 `renderOutput`(OUT 行,= 工具结果 = intercom 的回执文案)渲出。
5. `_1e.header` 的 `PLt(入参)` 因 `to`/`body` 不在 `DLt` 而返 null → 连摘要都没有。

⇒ **卡片只剩 OUT 一栏**。对比 `SendMessage` 走 `L1e`(完整 `dn`),IN(它的入参=撰写的消息)+ OUT(结果)双栏齐全。

## 我们能动的(均**不等于**真 IN 栏)

| 手段 | 改什么 | 效果 | 代价 |
|---|---|---|---|
| **充实 OUT 内容** | intercom 全控的回执文案([`lib/messages.mjs`](../../../plugins/intercom/lib/messages.mjs) 的 `sentP2p`/`sentRoom`/`sentBroadcast`) | 在**仅有的 OUT 栏**里把「发出的 body + 投递在线态 + 线程号」讲全 | 小、安全、零平台依赖 |
| **借 header 摘要露出发送内容** | 把 `send` 入参 `body` 改名为 `message`(`DLt` 关键词) | extension `_1e.header` 经 `PLt` 把消息文本显示在 `… [send] <消息摘要>` | **公开工具入参改名**:zod schema + 所有调用点 + 文档 + 测试 + MCP 工具定义全仓改;且只得 header 一行摘要、**仍非可点开 IN 面板** |
| **要真 IN/OUT 双栏** | 改 `_1e`(给 MCP 工具也走基类 `renderInput`)或开放插件注册渲染器 | 与 SendMessage 同款双栏 | **在 Claude Code 客户端侧**,非本仓库——对 Anthropic 的 feature request |

## 局限与待核验

- 仅静态读了压缩后的 `webview/index.js`(2.1.181),未运行期断点验证;但分派与两类渲染器的逻辑是直接的字符串/控制流,确定性高。
- 标识符名(`dn`/`_1e`/`L1e`/`PLt`/`DLt`/`k0`…)是该版本压缩产物,**跨版本会变**;结论(按 `mcp__` 前缀抹 IN 行)预计稳定,但升级后重核需重新定位。
- `DLt` 当前含 `message`/`channel` 等——若 Anthropic 后续把 MCP 工具的入参摘要逻辑扩展(或给 MCP 也渲 IN 行),本结论需更新。
- `registry` 的完整工具名清单以本次 grep 到的为准,可能随版本增减。

## 复现命令

```bash
EXT=~/.vscode-server/extensions/anthropic.claude-code-2.1.181-linux-x64/webview/index.js
grep -oE "class dn\{.{1400}" "$EXT"                       # 基类:IN/OUT 两行
grep -oE "class _1e extends dn\{.{500}" "$EXT"            # 通用 MCP:renderInput(){return null}
grep -oE "class L1e extends dn\{.{200}" "$EXT"            # fallback:SendMessage 走这里
grep -oE "function PLt\(e\)\{.{0,400}" "$EXT"             # header 摘要 + DLt 关键词
grep -oE "function k0\(.{0,400}" "$EXT"                   # 渲染器注册表/分派
```
