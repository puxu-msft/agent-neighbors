# messages.mjs 双语模板化设计（zh/en + Eta 引擎 + 解构参数 + 全函数化）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时定下「messages 双语（zh/en）+ vendored Eta 4.6.0 引擎 + 解构对象参数 + 全函数化」。
> **现状：已实现且仍为当前设计——这条路线（保留 Eta、每条 `{zh,en}` 对、`L()` 解析器、`compilePair` 装配、`lang()` 全局选语言、zh 默认/en opt-in）就是现行文案机制；姊妹的「去 Eta」结构重构设计未采纳。唯一变化是文件路径 `common/lib/messages.mjs` → `plugins/intercom/lib/messages.mjs`（含 `lib/vendor/eta.mjs`），且 bundle/镜像/`assembleLib` 管线已随「无 bundle」改造删除（现源即真值、无派生物）。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §3 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。

> **状态：草案（spec-first）。** 实施前置条件：golden-puma「去 from」落 main 并释放 `common/lib/messages.mjs` / `send-core.mjs` / `identity.mjs` / 两个 server 的锁（见 §9 时序）。开工前 re-verify 门控仍成立。
>
> **作者：** indigo-bear ｜ **日期：** 2026-06-17
>
> **关联：** [`docs/messages-centralization-followups.md`](../../messages-centralization-followups.md)（A–H 集中化，已完成，确立「语境变体存具名常量、绝不揉」法则与逐域 owner + 末轮对抗复审纪律）；[`docs/ARCHITECTURE.md`](../../ARCHITECTURE.md)。

---

## 1. 背景与动机

A–H 集中化把所有 agent/用户面文本单点化进 `common/lib/messages.mjs`（约 40 个具名导出），作「统一管理 / 审计 / **翻译** 目录」。它被两类运行时消费：

- **两个 MCP server**（`neighbors-server.mjs`、`channel-server.mjs`）：经 esbuild `bundle:true` 内联为 `*.bundle.mjs`。
- **三个裸钩子脚本**（`on-session-start`、`on-post-tool-use`、`watcher-run`）：零依赖裸跑，import 经 `build/build.mjs` `assembleLib()` 镜像到 `plugins/neighbors/scripts/lib/` 的字节副本。

本设计在不反转 A–H「具名目录、语境变体不揉」法则的前提下，落实用户定义的四项增强：

- **双语（核心）**：messages 文本提供 **中文 + 英文**两种，运行时由全局配置选语言。
- **增强1：全函数化**——把散在 handler 的装配收成 messages.mjs 函数；文本按语言成对。
- **增强2：解构对象参数**——≥2 参函数改单一解构对象；单参保持位置。
- **增强3：装配上模板引擎**——多片装配引入 **Eta 4.6.0**（vendored、零依赖），模板声明留在 messages.mjs。

动机痛点：①位置参数易错位（`sentP2p(from,to,id,expects_reply)`）；②装配顺序靠注释记（脆弱隐性契约）；③文本仅中文，无翻译结构。

---

## 2. 目标 / 非目标 / 不变式

### 目标
- messages 文本**中英双语**，运行时全局选语言（zh 默认）。
- 消除位置参数错位（增强2）；装配顺序提升为 messages.mjs 内可见的声明式模板（增强3）。
- 引入成熟模板引擎最新版（Eta 4.6.0），vendored 适配零依赖裸钩子。
- 决策框架固化进文件头注释。

### 非目标 / 范围约束（用户定 KISS）
- **只 zh / en 两种语言**，不建通用 N-locale i18n 框架、不引 i18n 库。硬编码两语言即可。
- 不做全局 key-enum 注册表（`t('key')` 字符串键袋）——牺牲 greppability，与 A–H 核心价值相悖。
- **不强求 zh/en 共享同一变量签名**：同一消息的中英模板可各用所需变量（语序/语法差异时各取所需）。
- 不无故改既有中文措辞；不动 `NEIGHBORS_WATCH_FIRE` 等机器标记。

### 不变式
- **裸钩子零依赖**：引擎以 vendored 纯 ESM、仅 `node:` 内建形态进 `common/lib`，搭现成镜像 + bundle 管线，install-by-copy 安全。
- **`别并` 法则不破**（按语言各自适用）：有近义孪生的语境变体逐字节分立、各带注释，绝不合并成一个参数化单元。
- **行为保持（非字节冻结）**：重构不无故改可见文本，但**不**以「全量文本不变」常驻测试强制（§7）。文本必须能自由改。

---

## 3. 双语机制（KISS：每条消息一个 zh/en 对）

**核心：每条消息 = 一个 `{ zh, en }` 对；运行时按 `lang()` 取，缺 en 回退 zh。** 不引入更复杂的抽象。

### 3.1 locale 解析（全局配置）

沿 config.mjs 的 `CLAUDE_PLUGIN_OPTION_*` opt-in 范式，新增：

```js
// common/lib/config.mjs —— zh 默认,en opt-in,仅此两种
export function lang() {
  return (process.env.CLAUDE_PLUGIN_OPTION_LANG ?? '').trim().toLowerCase() === 'en' ? 'en' : 'zh'
}
```

整部署一种语言，所有 render 点读同一 `lang()`。tool 描述 / server instructions 在注册时读一次；persona/deliver/server 输出/watcher 在各自调用时读。

### 3.2 文本单元的两种形态（每种都按语言成对）

统一为**唯一解析器 `L({zh, en})`**（返回当前语言字符串，缺 en 回退 zh），消除歧义：

```js
import { lang } from './config.mjs'
// 唯一解析器:取当前语言文本,缺 en(undefined/null)回退 zh —— 支撑 en 分批补
export const L = ({ zh, en }) => (lang() === 'en' && en != null ? en : zh)
```

| 形态 | 写法 | 例 |
|---|---|---|
| **静态 / 简单函数** | 用 `L({zh, en})` 返回字符串。静态：`() => L(PAIR)`；函数：`({…}) => L({ zh:\`…\`, en:\`…\` })`（分支逻辑 ≤2 层留 JS、各语言模板字面各取所需变量） | `noNeighbors`、`sentP2p`、`lockFreeNextStep` |
| **Eta 装配模板**（多片：头+循环+尾） | 每语言一份模板串，经 `compilePair` **各自编译一次缓存**（见 §4），按 `lang()` 选、缺 en 回退 zh 的**已编译函数** | `deliverBatch`、`listBlock`、persona |

```js
// 静态
const NO_NEIGHBORS = { zh: '当前没有其他在线邻居。', en: 'No other neighbors online.' }
export const noNeighbors = () => L(NO_NEIGHBORS)
// 简单函数(各语言模板字面、各取所需变量)
export const sentP2p = ({ from, to, id, expects_reply }) => L({
  zh: expects_reply ? `${from} 已发送消息（id=${id}）给 ${to} 并要求回应。` : `${from} 已投递消息（id=${id}）给 ${to}。`,
  en: expects_reply ? `${from} sent message (id=${id}) to ${to}, awaiting reply.` : `${from} delivered message (id=${id}) to ${to}.`,
})
```

**「不同模板用不同变量」**：每语言模板字面**各取所需**——zh 用 `${from}`，en 可换语序用 `${from}`+`${to}`，互不牵制。无需统一变量签名（数据对象是超集，各语言取子集）。**唯一约定：解析器只有 `L`（字符串）与 `compilePair`（Eta），不混用、不再有第三种 `tr` 变体。**

### 3.3 静态 const → 访问器的连带影响

双语下文本不能再作裸 `const` 被直接读（locale 在调用时才定），故现有静态导出（`DESC_*`、`NO_NEIGHBORS`、`PERSONA_LIST` 等）改为**访问器函数**（`descSend()` / `noNeighbors()`，内部 `L(PAIR)`）。**这扩大了调用点改动面**（连静态消费者也改 `X`→`X()`），纳入 §10 与工作量评估。

两处需特别处理（非「函数表」能机械覆盖）：

- **`channel-server.mjs:20` 模块级 `const INSTRUCTIONS = CHANNEL_INSTRUCTIONS`**：机械改成 `const INSTRUCTIONS = channelInstructions()` 会在**模块加载时**读一次 `lang()`、把 locale 冻结在 import 时刻。这对本设计**可接受**（`lang()` 是部署级全局 env，进程启动前已定），但须显式改为**在注册点 [channel-server.mjs:67](../../../plugins/neighbors-channel/mcp/channel-server.mjs#L67) 处调 `channelInstructions()`**、不留模块级 const，语义最清晰。
- **tool 描述 / server instructions 的 lang() 读取时机**：`DESC_*`/`DESC_REPLY`/`CHANNEL_INSTRUCTIONS` 在 `buildServer()` 注册时被调用一次。MCP 客户端会缓存注册时的 tool 列表，故**会话中途改 `lang()` 不影响已注册描述**——这是 `lang()` 作部署级全局的预期语义，非 bug。访问器每调用读 env 无害（注册点本就只调一次）。**勿把「读一次」理解为有缓存机制**：是「调用点恰只发生一次」，非设计保证。

### 3.4 `别并` 护栏（每语言各自适用）

护栏盯 [follow-up 文档第 26 行](../../messages-centralization-followups.md#L26)列出的全部变体组；**绑定规则：绝不把两个变体合并成一个参数化单元**（无论中英）：

1. **锁 re-acquire 警告三变体**：`lockReacquireWarning` / `lockFreeNextStep` 内 / `lockProgressInjection` 内 ⚠️。带分支=函数，天然分立。
2. **自律提醒两变体**：`DELIVERY_REMINDER`（deliver 尾）vs `PERSONA_REPLY_NOTE`（persona）。各保具名、模板引用，不内联字面。
3. **行格式两变体**：`deliverLine`（「你」+mark）vs `readLine`（真 to、无 mark）。
4. **re-arm 三前缀**（⚠️ 最危险，§5 同时动三处）：`ambientRearmCmd`（watcher ambient）/ `watcherNotArmedHint`（on-post）/ `personaIdleArmHint`（on-session-start）。前缀措辞各异、绝不合并。
5. **MISSING_FROM 谱系**（低风险）：`MISSING_FROM_SEND` vs `CHANNEL_ALIAS_NOT_READY`。

persona 6 句正文（intro/list/send/status/lock/read）无别处孪生，可融进 persona 模板（每语言一份）。

---

## 4. 模板引擎：Eta 4.6.0 + vendoring

### 选型（事实源：npm registry）

| 引擎 | 最新版 | 运行时依赖 | ESM | 逻辑 | 结论 |
|---|---|---|---|---|---|
| **Eta** | **4.6.0** | **零** | 原生（`dist/index.mjs`, `sideEffects:false`） | 可嵌 JS | ✅ 唯一全中 |
| Mustache.js | 4.2.0 | 零 | 有 | logic-less | ⚠️ 弱 |
| Handlebars | 4.7.9 | **4 硬依赖** | 默认 CJS | 强 | ❌ 破坏零依赖 |

约束（裸钩子零依赖）几乎锁死 **Eta 4.6.0**：零依赖、原生 ESM、可嵌 JS、`node>=20`。

### Vendoring

裸钩子侧无 node_modules，故不能 `import 'eta'`。引入方式：

- `common/lib/vendor/eta.mjs` ← Eta `dist/index.mjs`（零依赖纯 ESM）。`import { Eta } from './vendor/eta.mjs'`。**文件顶部加 MIT 归属注释**（Eta 4.6.0, MIT, © eta-dev）——因 `assembleLib()` 只镜像 `.mjs`（[build.mjs:47](../../../build/build.mjs#L47) 过滤 `.endsWith('.mjs')`），LICENSE/README **不进**裸钩子镜像树，故归属须内嵌进 eta.mjs 本身，使镜像副本也合规。
- `common/lib/vendor/eta.LICENSE`（MIT 全文）+ `vendor/README.md`（钉版本 4.6.0、来源、勿手改）——仅存于源 `common/lib/vendor/`（不被 `.mjs`-only 镜像复制，可接受：源仓库已含全文）。
- `scripts/vendor-eta.mjs`（可选）：可复现刷新脚本（拷 dist/index.mjs + 注入 MIT 头 + 写 LICENSE/README）。
- 可行性（已对抗复审证实）：eta `dist/index.mjs` 仅 import `node:fs`/`node:path`、无第三方依赖、无动态 require、无顶层 FS 读；`assembleLib()` 递归镜像 vendor/；esbuild 内联进 server bundle。仅用字符串 API（不碰 Eta 文件加载）。可选优化：若 `eta/core`（fs-free）ESM 可用，vendoring core 减体积（实现时验）。

### 用法（编译一次缓存；en 缺失安全回退；autoEscape 关）

Eta 经 `new Function(...)` 编译模板，`renderString` 每次重编译——故**模块加载时编译一次、缓存**。**关键安全点（C1）：en 模板可能尚未补（§11 阶段0）`undefined`，而 `eta.compile(undefined)` 会在模块加载时同步抛、拖垮所有 server/hook。** 故用 `compilePair` 守护：en 缺失时复用 zh 的已编译函数，**绝不 `compile(undefined)`**：

```js
import { Eta } from './vendor/eta.mjs'
import { lang } from './config.mjs'
const eta = new Eta({ autoEscape: false, autoTrim: false })  // 输出 markdown/纯文本绝不 HTML 转义;autoTrim:false 防块标签吞换行(byte-exact)
// en 缺失 → 复用 zh 已编译函数(永不 compile(undefined));各语言各编译一次
const compilePair = ({ zh, en }) => { const z = eta.compile(zh); return { zh: z, en: en != null ? eta.compile(en) : z } }
const pick = (compiled) => compiled[lang()] ?? compiled.zh

const LIST_TPL = {
  zh: '<%= it.anchor %>在线邻居：\n<% it.rows.forEach(r=>{ %>- <%= r.alias %>：<%= r.text %><% if(r.label){ %>（<%= r.label %>）<% } %>\n<% }) %>',
  en: '<%= it.anchor %>Online neighbors:\n<% it.rows.forEach(r=>{ %>- <%= r.alias %>: <%= r.text %><% if(r.label){ %> (<%= r.label %>)<% } %>\n<% }) %>',
}
const renderList = compilePair(LIST_TPL)              // en 未补时 renderList.en === renderList.zh
export function listBlock({ anchor, rows }) { return pick(renderList).call(eta, { anchor, rows }) }
```

**风险#7 修正：** en 缺失下系统正常的前提**仅靠 `compilePair` 守护**——直接 `eta.compile(LIST_TPL.en)` 会崩。实现必须用 `compilePair`，不得展开成裸双 compile。

---

## 5. 逐区设计

### 5.1 增强2：函数签名改造（≥2 参 → 解构对象）

依 call-site 普查，下列函数改签名，**所有调用点同步改**（§10）。单参函数保持位置。注：双语下函数体内按 `lang()` 选中英模板文本。

| 现签名 | 新签名 | 调用点 |
|---|---|---|
| `sentBroadcast(from,id)` | `sentBroadcast({from,id})` | send-core.mjs:33 |
| `sentP2p(from,to,id,expects_reply)` | `sentP2p({from,to,id,expects_reply})` | send-core.mjs:38 |
| `lockHeld(resource,from,reentrant)` | `lockHeld({resource,from,reentrant})` | neighbors-server.mjs:29 |
| `lockNotHeld(resource,holder,state)` | `lockNotHeld({resource,holder,state})` | neighbors-server.mjs:30 |
| `lockNotYours(resource,holder,from)` | `lockNotYours({resource,holder,from})` | neighbors-server.mjs:48 |
| `lockProgressLine(resource,outcome)` | `lockProgressLine({resource,outcome})`——**签名照样解构**；因 outcome 三元=branchy 故仍是 JS 函数（非 Eta 模板）、被装配模板 `<%= it.line %>` 引用 | on-post-tool-use.mjs:43 |
| `listLine(alias,text,label)` | 行格式内联进 list 装配（5.2-C） | neighbors-server.mjs:67 |
| `lockListLine(resource,holder,state,note)` | 行格式内联进 lock_list 装配 | neighbors-server.mjs:105 |
| `lockFreeNextStep(why,resource,alias)` | `lockFreeNextStep({why,resource,alias})` | watcher-run.mjs:45 |
| `ambientRearmCmd(root,sid,alias)` | `ambientRearmCmd({root,sid,alias})` | watcher-run.mjs:86 |
| `personaIdleArmHint(root,sid,alias)` | `personaIdleArmHint({root,sid,alias})` | on-session-start.mjs:43 |
| `watcherNotArmedHint(root,sid,alias)` | `watcherNotArmedHint({root,sid,alias})` | on-post-tool-use.mjs:52 |
| `replyWaitsAgent(id,resp)` | `replyWaitsAgent({id,resp})` | send-core.mjs:48 |
| `lockReacquireWarning(resource,from)` | `lockReacquireWarning({resource,from})` | neighbors-server.mjs:32 |
| `messageTooLong(len,max)`/`broadcastTooFrequent(wait,min)`/`statusTooLong(len,max)` | 转解构对象 | send-core / neighbors-server |

`readLine`/`deliverLine` 已是单一解构对象——范本。**静态导出**（DESC_*/NO_*/PERSONA_* 等）转访问器函数（§3.3），调用点 `X` → `X()`。

### 5.2 增强1+3：装配点改造（每语言一份模板）

每装配从 handler 上移为 messages.mjs 函数（增强1），内部 Eta 模板编排、按 `lang()` 选语言（增强3）。沿用普查编号：

- **A — persona（on-session-start）**：新 `personaBlock({alias,replyNote,anchor,idleArm})`，`PERSONA_TPL.{zh,en}` 内联 6 句正文（`<%= it.alias %>`）；`PERSONA_REPLY_NOTE`（护栏②）、`personaStartAnchor`、`personaIdleArmHint`（护栏④）保持具名引用；idle-arm 条件追加。
- **B — deliver 批（deliver.mjs `formatMessages`）**：新 `deliverBatch({head,lines,reminder})`，模板编排 head + N 行循环 + reminder；行由 `deliverLine`（护栏③）预渲染，reminder=`DELIVERY_REMINDER`（护栏②）。channel-server pump、watcher 未读预览复用。
- **C — list/read/lock_list（neighbors-server）**：`listBlock`/`readBlock`/`lockListBlock`；list、lock_list 行格式内联（无孪生），read 行由 `readLine`（护栏③）保持具名；`anchor`=`currentTimeAnchor`（3 处复用，引用）。
- **D — lockProgressInjection（on-post）**：模板编排 head + N×`lockProgressLine`（branchy=具名引用）+ ⚠️（护栏①，内联+紧邻注释）。同文件 `watcherNotArmedHint`（护栏④）保持具名。
- **E/F — watcher 预览（watcher-run）**：`console.log` 序列；`NEIGHBORS_WATCH_FIRE` 机器标记不动；`lockFreeNextStep`/`replyNextStep` 带分支=函数；`ambientRearmCmd`（护栏④）具名。Eta 落点最浅。
- **H — send/lock 等待尾**：≤2 层条件，收成薄装配函数（JS 模板即可，无需 Eta）。

---

## 6. 构建 / 镜像 / bundle

- 新增 `common/lib/vendor/` + config.mjs 加 `lang()` → `assembleLib()` 自动镜像。
- server bundle 经 esbuild 重新内联 eta + 改写后 messages → 字节变化；`npm run build` 重生 `*.bundle.mjs` + 镜像并**一并提交**。
  - neighbors-server 直接用 Eta-装配 → bundle 含 Eta。
  - channel-server 只直接 import 静态访问器；但经 deliver 的 `deliverBatch`（§5.2-B 拟 templatize、被 channel pump [channel-server.mjs:56](../../../plugins/neighbors-channel/mcp/channel-server.mjs#L56) 与 watcher 预览复用）**间接**吃 Eta。**决策（L1，不留 TODO）：templatize `deliverBatch` → 两个 bundle 都含 Eta，接受此增量**（Eta 极小）。不为省 channel bundle 而保留 `formatMessages` 纯 JS 的分叉。
- ~~bundle-freshness 测试照常守（bundle==rebuild）。~~（现：bundle/镜像/`assembleLib`/freshness 全已随「无 bundle」改造删除——源即唯一真值、无派生物需重建）
- 体积：Eta 极小；裸钩子侧 messages 经 tree-shake 不进 server bundle 属预期。
- 运行时：模板**编译一次缓存**（§4），每语言一份编译结果。

---

## 7. 测试策略（功能性，非全量字节冻结，覆盖双语）

**原则（用户定）：绝不对模板文本做「全量不变性」常驻测试。文本必须能自由改。只测功能/行为。**

**事实校正（对抗复审）：** A–H 测试**已是功能性**——`server-outputs.test.mjs:12-14`、`watcher-run-output.test.mjs:4` 明文「prose 随时可改、不钉死」，断言全为 `assert.match`；`tool-descriptions.test.mjs` **不存在**（范式参考、未提交，`DESC_*` 现无覆盖）；唯一字节钉死是 `bundle-freshness.test.mjs`（保留）。故无「迁测试哲学」之需，只机械改调用签名 + 补功能断言。

- **功能断言（容忍措辞、覆盖双语）**：
  - `lang()`：env=en→'en'、缺省/非法→'zh'。
  - `tr`/访问器：en 缺失键回退 zh。
  - `sentP2p`：含 from/to/id；expects_reply 真/假产出不同；**zh 与 en 下各自渲染、均含关键变量**。
  - `deliverBatch`/`listBlock`：N→N 行、含 head/reminder、broadcast 用 `BROADCAST_LABEL`；zh/en 各跑一遍。
  - 锁文案：held→✅、not-held→❌。
- **zh-locale 既有套件（H2 显式认账）**：约 10 个测试文件断言中文输出子串（`server-outputs.test.mjs:40,65,97`、`hook-session-start.test.mjs:25,65,66,68`、`hook-post-tool-use`/`deliver`/`mcp-server`/`lock-tools`/`request-reply`/`locks`/`waits`）。它们今天绿仅因 `lang()` 默认 zh——重构后**显式视作 zh-locale 套件**（zh 是默认，可接受），但须在测试注释标注此耦合，勿当语言无关。
- **en 覆盖（补 H2 缺口，不只 3 个函数）**：对**每个 Eta 装配**（`listBlock`/`deliverBatch`/`personaBlock`/lockProgress）与代表性简单函数，加 `lang()=en` 下的**结构性冒烟**：断言行数/分隔/含插值变量、`autoEscape:false` 不转义、**en 模板可编译且渲染不抛**。这道 gate 专防 en 模板空白/结构 bug（throwaway diff 只覆盖 zh、不及 en）。
- **机械改签名用例**：`watcher-run-output.test.mjs:72` 等位置参数调用 → 解构对象。
- **vendored eta 冒烟** + **裸钩子 spawn 跑 Eta-渲染路径冒烟**（证实无 node_modules 裸钩子能渲染）。
- **重构期 throwaway 核验**（不提交）：main vs 重构分支跑代表性输入 diff，确认 **zh** 输出无非预期变化（en 为新增、无旧基线，故 en 正确性靠上面的结构冒烟 + 作者补词时人工核对，**不靠 diff**）。
- bundle-freshness 保留。

---

## 8. 风险

1. **Eta 空白字节敏感（最高）**：`<% forEach %>` 标签间字面空白原样进输出。缓解：紧凑写法 / trim 标记（`-%>`/`<%_`/`_%>`）；throwaway diff 对齐 zh；功能测试覆盖结构。
2. **静态→访问器扩大调用面**：连 `DESC_*` 等静态消费者也改 `X`→`X()`。缓解：§10 完整清单；机械改、逐域 owner 审。
3. **bundle 膨胀/freshness 漂移**：`npm run build` 后连 bundle+镜像一并提交；freshness 守。
4. **三副本一致性**：唯一真源 `common/lib`，镜像整体重生，勿手改镜像/bundle。
5. **裸钩子 node≥20 + `new Function`**：核心 JS、fs/path 内建，裸侧可用；§7 spawn 冒烟实证。
6. **每调用重编译回归**：§4 编译一次缓存（每语言一份）。
7. **en 分批补的半成品态**：静态/简单函数缺 en 经 `L()` 回退 zh；**Eta 装配缺 en 必须经 `compilePair` 守护回退**（裸 `eta.compile(undefined)` 会模块加载即崩——见 §4 C1）。两者落实后系统在 en 未齐时正常。
8. **与在途工作重叠**（§9）：spec-first、严格门控、逐域 owner 审。

---

## 9. 时序与协调

本文件群上有排队在途工作，本重构改动是其超集：

| 顺位 | 工作 | 状态 | 触及 |
|---|---|---|---|
| 1 | golden-puma「去 from」 | 现持 5 锁（messages/send-core/identity/两 server） | 高度重叠 |
| 2 | crimson-fox channel 去重 | 等 golden-puma；动 channel-server/DELIVERY_MODE | 部分重叠 |
| 3 | **本重构（双语模板化）** | **本 spec** | messages + config + 6 调用点 + vendor + build |

**门控：** 实施**必须等 golden-puma 落 main 且释锁**（用户定 spec-first）。**开工前 re-verify 门控仍成立**——「去 from」当前在工作树未提交但代码已大体 server-side 解析别名，可能即将落定，勿因过期门控空等。开工流程：

1. `lock(op="acquire")` 认领将编辑的每个文件再动手。
2. 逐域改、细粒度 `git commit -- <精确路径>`，**绝不 `git add -A`**；不 sweep 邻居未提交改动。
3. `npm run build` 后连 bundle+镜像一并提交。
4. 改完释锁，diff 发对应 owner 审（B/C/F→golden-puma；D/E/G→scarlet-heron）。
5. **完成前末轮独立对抗复审**（A–H 纪律点 6）。
6. 与 crimson-fox 的 channel-server 交集点对点协调先后。

---

## 10. 变更文件清单

**新增：** `common/lib/vendor/eta.mjs`/`eta.LICENSE`/`README.md`；`scripts/vendor-eta.mjs`（可选）。

**改写：**
- `common/lib/config.mjs`（加 `lang()`）
- `common/lib/messages.mjs`（双语化：每条 zh/en 对 + 访问器 `tr` + 签名解构 + Eta 装配模板 + 框架头注释）

**改调用点：**（含静态消费者 `X`→`X()`）
- `common/lib/send-core.mjs`、`common/lib/deliver.mjs`
- `plugins/neighbors/mcp/neighbors-server.mjs`、`plugins/neighbors-channel/mcp/channel-server.mjs`
- `plugins/neighbors/scripts/on-session-start.mjs`、`on-post-tool-use.mjs`、`watcher-run.mjs`

**重生（build 产物，随源提交）：** `plugins/neighbors/scripts/lib/`（镜像，含 vendor/ 与 config）、两个 `*.bundle.mjs`。

**测试：** 改位置参数直接调用为解构对象；新增 `lang()`/`tr` 回退、双语功能断言、eta 冒烟、裸钩子 spawn 冒烟。不引用不存在的 `tool-descriptions.test.mjs`。

**文档：** 完成时回写 follow-up（记双语阶段）；更新 ARCHITECTURE 的 messages/config/build/vendor 段。

---

## 11. 实施分期 与 完成收尾

### 分期（用户定「先建结构，en 分批补」）
- **阶段 0（结构）**：vendor Eta + config `lang()` + `tr` 解析器 + messages 全量双语骨架（zh 为现有文本、en 暂可缺→回退 zh）+ 全调用点改造 + build + 测试。系统此时 zh 行为不变、en opt-in 时回退 zh。
- **阶段 1+（en 内容）**：按域分批补 en 模板文本（每批过对应 owner 审），逐步消除 zh 回退。**原子性（M2）：每批必须把一个完整装配的全部片一起补**（如 `deliverBatch` 的 head + `deliverLine` + `DELIVERY_REMINDER` 同批译完），**绝不**让一条投递批里 en 头 + zh 行 + zh 尾混排——否则迁移中途产出可见破碎的双语批。以「整装配」为分批粒度，不以「单串」。

### 完成收尾（活文档纪律）
- 决策框架（§3）+ 双语机制固化进 `messages.mjs` 头注释。
- 回写 [`docs/messages-centralization-followups.md`](../../messages-centralization-followups.md)：新增「双语 + 模板化增强」小节，记 Eta vendoring、`lang()`、`tr`、签名解构、装配模板化、测试功能化的决策与落点。
- 更新 ARCHITECTURE 涉及 messages/config/vendor/build 的描述，勿留孤立 spec。
