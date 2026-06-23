# messages.mjs 结构重构设计（统一模板字面量 + 按语言分模块，去 Eta）

> ⚠️ **已归档·时点快照(仅供溯源)。** 当时提议把 messages 重构为「纯模板字面量 + 按语言分 `zh.mjs`/`en.mjs` 模块、**去掉 Eta 引擎**」。
> **现状：未采纳——这条「去 Eta」路线没有落地；实际实现走的是姊妹设计 [messages 双语模板引擎](./2026-06-17-messages-template-engine-design.md)，即 **保留并 vendored Eta 4.6.0** + 每条 `{zh,en}` 对 + `L()` 解析器 + 解构参数。当前文案单一来源是 `plugins/intercom/lib/messages.mjs`（含 `lib/vendor/eta.mjs`），仍以 Eta 装配多片模板。** 当前实现以 [`ARCHITECTURE.md`](../../ARCHITECTURE.md) §3 为准，演进史见 [CHANGELOG](../../../CHANGELOG.md)。
> 本文路径 `common/lib/messages.mjs`、`镜像/bundle`/`assembleLib`/`freshness` 机制均已过时（现 `plugins/intercom/lib/messages.mjs`、无 bundle、无镜像）。

> **状态：草案。** 实施**强门控**：messages.mjs 现被 crimson-hawk 锁（read→query 迁移中），olive-owl（锁增强已落）/azure-lynx（待删 reply）在途。本重构**重写整个文件**，必须等 read→query + reply 删除落 main、且广播协调后再做。本文不动任何代码。
>
> **作者：** indigo-bear ｜ **日期：** 2026-06-17

## 1. 问题（当前 `common/lib/messages.mjs` ~267 行的维护性病灶）

**根因：四种形态混用，看不出每条在干什么。**

1. **`L({ zh: '…', en: null })` × ~80**：en 全为 `null`，每条背一个零信息壳。
2. **Eta 是净负担**：循环移进 JS 后，Eta 模板退化成 2-3 插值孔空壳（`<%= it.anchor %>在线邻居：\n<%= it.body %>`），只剩成本——`<%= it.x %>` 语法噪音、`compilePair/pick/renderBlock` 间接、vendored 依赖、autoTrim 坑、且**一条消息散成 `*_TPL`+`row`+`block` 三块**。
3. **三种插值语法并存**（Eta `<%= %>` / JS `${}` / 纯串）+ **4 种形态**（静态访问器/分支函数/Eta 模板/persona JS）——读一段切一次脑子，**完全看不出每条干什么、用于什么**。
4. **单文件塞 ~10 域**：多人战场（olive-owl 锁 / crimson-hawk query / azure-lynx reply），锁竞争不断。

## 2. 目标：每条都是同一种「完整模板」

~~**一条消息 = `// 用途` 注释 + 一个 `(解构变量) => \`模板字面量\`` 函数。** 去 Eta、去 L 壳、去三块拆分。~~（现：未采纳——实现保留了 Eta 与 `L({zh,en})` 解析器，见姊妹设计 messages 双语模板引擎）

```js
// messages/zh.mjs —— 每条都长这样：
// 点对点发送回执（expects_reply 决定措辞）
export const sentP2p = ({ from, to, id, expects_reply }) =>
  expects_reply ? `${from} 已发送消息（id=${id}）给 ${to} 并要求回应。`
                : `${from} 已投递消息（id=${id}）给 ${to}。`
// 在线邻居列表：锚点 + 头 + 每邻居一行（无状态占位 / 可选新鲜度）
export const listBlock = ({ anchor, rows }) =>
  `${anchor}在线邻居：\n` +
  rows.map(({ alias, text, label }) =>
    `- ${alias}：${text ?? '（无任务简述）'}${label ? `（${label}）` : ''}`).join('\n')
```

一致性：**一种语法**（只 JS `${}`）、**一处看全**（循环就地 `map().join()`）、**自解释**（destructure 列变量、`// 用途`说意图、字面量即输出）。

## 3. 目标结构（按语言分模块 + 调用点 import 不变）

```
common/lib/messages.mjs          解析器入口：按 lang() 合并 zh+en、缺 en 回退 zh；对外 API 同名（调用点零改动）
common/lib/messages/zh.mjs       全部中文文案：// 用途 + (vars)=>`模板`，按域分段
common/lib/messages/en.mjs       英文覆盖（初始可空/分批补；缺 key 自动回退 zh）
```

- **无 engine.mjs**（去 Eta 后没有引擎要分离）；纯渲染 helper（如 `lockTargetArg`、`currentTimeAnchor`）放 zh.mjs 顶部或一个 `shared.mjs`。
- **解析器（messages.mjs）**：`lang()` 测试会运行时切换，故按调用解析。方案①具名 re-export 包装 `export const X = (...a) => active().X(...a)`（`active()=lang()==='en'?{...zh,...en}:zh`）——调用点 `import { X } from './messages.mjs'` **零改动**、可 tree-shake、messages.mjs 成"消息名清单"。
- 结构化工具描述 `descSend()={summary,params}` 保留（schema 数据、非模板）。

## 4. 不变式

- **zh 输出逐字节不变**（纯结构重构）：靠现有功能/结构测试 + 实施期一次性 throwaway diff 守（非常驻 byte-pin，遵 [[tests-behavior-not-template-text]]）。
- **调用点 import 不变**（方案①）。
- **镜像/bundle**：`messages/` 子树随 `assembleLib` 递归镜像、esbuild 内联；`npm run build` 重生、freshness 守。删 `vendor/eta.mjs` + 其 bundle 内联。
- **`别并` 护栏**：变体各自具名、保注释。

## 5. 迁移步骤（门控解除后）

1. 锁 `common/lib/messages.mjs`，广播预告。
2. 建 `messages/zh.mjs`：把现 ~80 条逐条**去 `L` 壳 + 去 Eta**（`*_TPL`/`renderBlock` 改为模板内 `map().join()` 直拼）、加 `// 用途` 注释，zh 文本逐字节照搬；纯 helper 单列。
3. 建 `messages/en.mjs`：初始空（缺 key 回退 zh）。
4. 改写 `messages.mjs` 为解析器（具名 re-export）。删 `common/lib/vendor/eta.mjs`、卸 `eta` devDep。
5. `npm run build` 重生镜像+bundle；`npm test` 全绿；throwaway diff 验 zh 输出零变化。
6. 末轮独立对抗复审；提交；释锁；diff 给受影响 owner。

## 6. 时序与协调（强门控）

- **不可与在途并行**：read→query（crimson-hawk，正锁 messages.mjs）、reply 删除（azure-lynx）都重改本文件；全文件重写叠加=灾难。
- **实施窗口**：等二者落 main、messages.mjs 稳定，抢一次锁一次性做完（机械可快），邻居在新结构上 rebase 后续。
- 预告已广播；待 crimson-hawk/azure-lynx ping「messages.mjs 已稳定」后开工。
