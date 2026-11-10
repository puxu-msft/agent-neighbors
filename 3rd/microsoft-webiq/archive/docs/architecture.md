# 架构

11 个源文件，每个只做一件事。下面按依赖方向从底往上列，并写明**每一处不能被打破的不变量**——它们多数是踩出来的，逐条见 [`inherited-defects.md`](inherited-defects.md) 与 [`reviews.md`](reviews.md)。

## 模块图

依赖方向自上而下。为可读起见略去了 `text.ts` 的入边——除 `main.ts` 外几乎每个模块都用到它。

```mermaid
graph TD
    main[main.ts<br/>可执行入口] --> server[server.ts<br/>MCP 工具注册]
    server --> search[search.ts]
    server --> browse[browse.ts]
    server --> settings[settings.ts]
    server --> verticals[verticals.ts]
    server --> sourceurl[source-url.ts]
    search --> settings
    search --> verticals
    search --> render[render.ts]
    search --> transport[transport.ts]
    browse --> settings
    browse --> render
    browse --> transport
    browse --> sourceurl
    browse --> upstream[upstream-error.ts]
    verticals --> sourceurl
    verticals --> render
    settings --> verticals
    transport --> upstream
    render --> text[text.ts]
    upstream --> text
```

## 各模块的职责与不变量

### `text.ts` —— 字节与字符原语

`utf8Length`、`truncateToBytes`、`truncateToChars`、`asText` / `asLine` / `asScalarLine`。

- **这里是最内层循环，任何按字符的分配都会被放大成百万次。** 所以 `utf8Length` 走 `Buffer.byteLength`（只量不编码），码点的 UTF-8 宽度用算术得出而不是过一遍 `TextEncoder`，截断只在末尾切一次而不是逐字符拼串。改动这三处之前先看基准：把它们写回「每字符 new TextEncoder」的写法，截断路径会慢约 21 倍。
- **`truncateToBytes` 不得切开码点**，`truncateToChars` 不得留下孤立的高位代理。`JSON.stringify` 会把孤立代理编成 `\udXXX` 文本，一路带进模型看到的内容里，而且**在渲染出的原始字符串上是测不出来的**——测它必须把记录行解析回来再验。
- **`asScalarLine` 对对象与数组返回空串**，绝不能改成 `String(value)`：那会渲染出字面的 `[object Object]`，还会挡住调用方回退到同一信封里其他可用字段。

### `source-url.ts` —— 来源 URL 政策

- **URL 要么原样返回，要么整条结果丢弃，绝不改写。** 不 trim、不规范化：`trim()` 会剥掉 U+00A0 这类 `new URL()` 本会百分号编码的字符，从而悄悄换成另一个 URL；它还能把超长 URL 拉回长度上限之内而绕过拒绝。
- 拒绝字符集是 `[\p{Cc} ]`（C0/C1 控制字符加 ASCII 空格），**刻意不是 `\s`**：后者还会拒绝 U+00A0、U+2000–U+200A、U+3000 等 19 个 `new URL()` 完全接受并百分号编码的字符，等于因为解析器根本不介意的字符丢掉合法来源。

### `render.ts` —— JSON Lines 与字节预算

- **搜索与抓取共用这一份预算算术。** 它们曾各有一份，然后漂了：其中一份多算了一个从未写出的换行，于是恰好填满剩余空间的记录会让输出超限 1 字节。**不要再分叉。**
- 记账是精确的，不是近似的：n 条记录时输出为 `header` + `"\n\n"` + 各行以 `"\n"` 相连 + 可选 footer，即 `header + footer + 1 + Σ(line + 1)` 字节。`used` 就从这个常量起算、每条加 `line + 1`。**注释里写明了这个推导，改动前请重新推一遍。**
- **承诺句（「后面每行是一条记录」）只在真会有内容跟随时才输出。** 预算装不下时保留截断提示而不是保留承诺——读者能对「被截断了」采取行动，而一个承诺了记录却什么都没有的表头只是错的。
- `fitRecord` 的收缩：**allowance 按原始字节计，预算按渲染后字节花**，两者单位不同。用渲染后的溢出量去减原始 allowance 会在转义膨胀 2 倍时把它一次打到 0，整段正文被丢掉。现在的做法是原始估算作首猜（无需转义时一次命中），再对原始字节做二分；`high - low` 严格递减故必然终止。首猜命中时上界收紧到「剩余预算 + 1」，因为多一个原始字节至少要多一个渲染字节。
- 最初的实现把正文压到 201 字符后条件恒真，`pop()` 永远轮不到，会死循环。
- `safeJson` 先 `test` 再 `replace`：常见情况无需转义，跳过重建字符串。

### `upstream-error.ts` —— 三种错误信封

- 微软的 `errorCode`/`errorCategory`/`userMessage`/`technicalDetails`、ghc-api 路由的 `{"error":{"message","type"}}`、ghc-api 鉴权门的 `{"error":"<code>","message":"..."}`。**删掉任何一个分支，都会把一整类失败降级成光秃秃的 `HTTP <status>`。**
- **ghc-api 把上游 401 改写成 503**，那读起来像临时故障、会诱发永远不可能成功的重试。识别这句话并明说「重试没用」。

### `transport.ts` —— 一次 POST

- **取消的首因按「哪个信号触发」锁存，不是事后推断。** 调用方完全可以用自己的 `TimeoutError` 取消，那时 reason 说明不了是谁产生的；而事后同时看两个信号，会在第二个信号先于 rejection 被观测到时报错原因。
- 连接被拒时要说「代理多半没启动」，而不是只报 `fetch failed`——这是本插件最常见的故障。注意 Node 会按尝试的地址数把错误包成两种形状，`cause.code` 与 `cause.errors[].code` 都要读。
- 响应读取有 1 MiB 上限，`content-length` 预告与实际字节都要挡。
- `Attempt` 把超时预算与取消信号绑成一次调用，**因为 browse 的 202 会在同一个 deadline、同一次取消下发出多个请求**。它的 `sleep` 与 abort 竞速：裸 `setTimeout` 会让被取消的抓取一直挂到宣告的延迟结束，而那个上限是十分钟。

### `verticals.ts` —— 每个垂类的完整契约

- **请求与响应两半必须写在一起。** 分开就会漂：有人给表加了字段却没动映射器，错配只表现为生产环境里一段空的正文。
- **只发该垂类文档化的字段。** ghc-api 原样转发、由微软校验，所以多发一个字段不是无害的：`maxResults` 对 classic 没有意义，`contentFormat` 与 `maxLength` 压根不在 images / videos 的契约里。
- **classic 的行允许没有 URL**（时区、祈祷时间这类答案本就不是可引用网页），其余垂类一律「URL 不可用就整条丢弃」。

### `settings.ts` —— 配置

- 两个来源：可选的 `config.json`，以及压过它的环境变量。**警告要报出值实际来自哪里**，否则读者不知道该改文件还是改环境。
- **设了却一个合法垂类都没有 → 启动失败**，不退回 web：那会悄悄搜一个用户没要的索引。**未设或留空才是默认。**
- **endpoint 指向兄弟服务（`/v3/browse` 等）→ 启动失败**：那样抓取能用而所有搜索 fail closed，留下一个必然报错的工具在列表里。
- `endpointFor` 对非标准路径 **fail closed**，不猜。猜错会花掉真实配额。
- **配置只在启动时读一次。** 工具 schema 在注册时由 `verticals` 决定、之后无法改变，所以「自动重载」只能是半真的承诺——而关于配置的半真承诺比没有承诺更糟。

### `search.ts` / `browse.ts` —— 两个操作

- **classic 按答案类型轮流取行**，不是把数组一个个取满：否则一个很长的 `webResults` 会吃光配额，其他答案类型一条都看不见。轮转顺序固定在代码里，**不依赖 JSON 键序**——同样的内容换个字段顺序返回，不该让调用方看到不同的答案。
- `maxResults` 限制的是**上游候选槽位**，不是最终存活条数。切片发生在 URL 校验之前，这是有意的契约，有测试钉住。
- browse 的 202 轮询有**最小退避下限**：上游回 `"0s"` 时按字面执行会把一次调用放大成数百次请求。

### `server.ts` / `main.ts` —— MCP 面与入口

- **只启用一个垂类时，schema 里不出现 `vertical` 属性**：单值枚举对模型没有可操作信息，只占上下文。此时**工具描述必须按那个垂类改写**——那正是模型只有描述可依据的场景。
- `webiq_browse` 声明 `readOnlyHint: false`：标注是整件工具级的，而 `live_crawl: true` 会发起按需抓取（专门的 430 状态码为证），标成只读属于过度声称。
- **入口不做任何自检。** 靠比较 `import.meta.url` 与 `process.argv[1]` 判断「我是不是被直接运行」，在插件根经符号链接时为假，进程于是不连接 transport——没有任何报错。

## 测试布局

测试大体按源模块划分，但**不是一一对应**：`verticals.ts` 的契约在 `search.test.ts` 里验（因为只有走一遍 `search()` 才能同时看到请求体与归一化结果），`upstream-error.ts` 在 `transport.test.ts` 里验（错误信封只在一次真实调用里才有意义），`main.ts` 由 `server.test.ts` 的入口测试覆盖。现有 9 个 `.test.ts`：`text`、`source-url`、`render`、`settings`、`search`、`browse`、`transport`、`server`、`bundle`。

三条纪律：

- **凡是会触达渲染器预算循环的断言都在可被杀死的子进程里跑**（`tests/helpers.ts` 的 `runInChild`）。若那个循环再次不终止，在测试进程内调用会占死事件循环，整个套件挂起而不是变红——而挂起的套件只能从外部杀掉，得不到任何可用结果。
- **子进程用的 fixture 定义在 `tests/fixtures.ts`，不写在模板字符串里。** TypeScript 看不进字符串，这个盲区已经造成过两次假绿：一次 fixture 漏了必填的 `vertical`，一次 `passage` 字段名拼错——两次都是「声称覆盖预算循环」的扫描其实在量别的东西，却全程绿着。`runInChild` 的开头有一道哨兵先证明 fixture 成形。
- `tests/bundle.test.ts` 验的是**发行产物**：与源码重建物的语义哈希比对（防止提交的 bundle 过期而测试仍全绿），加上真的起它走完一次 MCP 调用与一次 `config.json` 读取。
