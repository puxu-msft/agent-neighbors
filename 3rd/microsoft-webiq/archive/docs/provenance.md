# 出处与分歧

## 上游

| 项 | 值 |
| --- | --- |
| 仓库 | <https://github.com/sxwxs/claude-webiq-search> |
| 摘取的 commit | `4610763a8e0f8d60ef9378ad10e665edba4a28d7` |
| 该 commit 的日期与主题 | 2026-08-14，「Harden plugin for public release」 |
| 摘取日期 | 2026-08-31 |
| 许可证 | MIT，版权 sxwxs，随 `LICENSE` 原样保留 |

上游仓库当时只有两个提交（`Initial release` 与上述 harden 提交）。摘取时未保留 `.git`，与本库其他 `my/3rd/` 插件的做法一致。

## 与上游的分歧

**改名。** 插件名与包名由 `claude-webiq-search` 改为 `microsoft-webiq`，与本库的目录名 `my/3rd/microsoft-webiq/` 一致。MCP server 名保持上游的 `webiq` 不变，所以工具全名是 `mcp__plugin_microsoft-webiq_webiq__webiq_search`（上游文档里写的是 `mcp__plugin_claude-webiq-search_webiq__webiq_search`）。版本号从 `0.1.0` 提到 `0.2.0`。

**删除上游的 `.claude-plugin/marketplace.json`。** 两个理由。其一，改名之后它声明的 `claude-webiq-search` 与本副本自相矛盾。其二（这条是实测的）：目录里存在 marketplace 清单时，`claude plugin validate .` 校验的是**marketplace 清单**并直接通过，插件清单根本不会被检查——对照组 `my/3rd/codegraph`（只有 `plugin.json`）走的就是插件清单校验并报出了 description 警告。本库的注册点是 `my/.claude-plugin/marketplace.json`，不需要插件内再有一份。

**保留 `.github/workflows/ci.yml`。** 它在 `~/.claude` 里永远不会执行，是死配置；保留只为便于日后与上游对照同步。

**加了 `"private": true`。** 这份副本不会发布到 npm，标上可防误发。

**`repository` / `homepage` / `bugs` / `author` 仍指向上游。** 代码主体是上游的，这些字段记录的是事实来源，不改。

**新增 `src/main.ts`。** 上游把可执行入口和可导入模块合在 `src/server.ts`，靠比较 `import.meta.url` 与 `process.argv[1]` 判断是否要启动。拆开之后入口无条件启动，见 `inherited-defects.md` 的 F-2。构建入口相应从 `src/server.ts` 改为 `src/main.ts`。

**修了 6 个继承缺陷、补了 30 条回归与冒烟测试**（上游原有 17 条，现共 47 条）。继承缺陷逐条见 `inherited-defects.md`；对本副本改动的终审发现逐条见 `final-review-disposition.md`。

**接口增强**（依据是官方文档与 ghc-api 源码，均未对真实服务验证）：

- 新增 `webiq_browse` 工具，打 `/v3/browse`，含 202 有限重试与 403 / 404 / 430 的专门提示；browse 端点由搜索端点派生，路径非标准时 fail closed。
- 新增 `CLAUDE_WEBIQ_LANGUAGE` / `CLAUDE_WEBIQ_REGION` / `CLAUDE_WEBIQ_SAFE_SEARCH` / `CLAUDE_WEBIQ_BROWSE_TIMEOUT_MS` / `CLAUDE_WEBIQ_BROWSE_CONTENT_FORMAT`，前三者默认不发送以保持零回归。
- 结果里多保留 `crawledAt` 与 `language` 两个字段。
- 错误信息带上 `errorCode` / `errorCategory` / `retryAfter`，并识别 ghc-api 把上游 401 改写成 503 这个重试陷阱。
- 连接被拒时明确指出「代理多半没启动」，而不是只报 `fetch failed`。
- **部分**配置项非法或越界时向 stderr 写警告：四个数值变量、`SAFE_SEARCH`、以及两个 `CONTENT_FORMAT` 走校验，`LANGUAGE` 与 `REGION` **刻意不校验**（合法取值是 Microsoft 发布的清单，插件没有携带它，拒绝一个它不认识的值比转发更糟）。`ENDPOINT` 非法则直接抛异常、server 起不来，那是 fail fast 而非回退。
- 一条记录都装不下预算时，输出也会带上截断提示，而不是只剩一个表头让模型分不清「没搜到」和「被预算吃光」。
- browse 的 202 等待与取消信号竞速，取消立即生效；内部轮询有 1 秒下限，避免上游回 `retryAfter: "0s"` 时把一次调用放大成请求风暴。
- `webiq_browse` 声明 `readOnlyHint: false`：标注是整件工具级的，而 `live_crawl: true` 会发起按需抓取，标成只读属于过度声称。
- 新增 `tests/bundle.test.ts`：比对 `dist/server.mjs` 与源码重建产物（比对前剥掉 esbuild 的路径注释），并真的起打包产物走完一次 MCP 调用。`package.json` 的 `check` 相应改为 `typecheck && build && test`，让构建先于测试。

## 刻意没有做的

**没有把 `max_results` 上限从 10 提到接口允许的 50。** 工具输出有 48 KiB 预算，取 50 条的实际效果是取回来再截掉大半。要提高必须连输出预算一起重新设计。**注意这条与 F-1 有关**：那个死循环恰恰是在「所有正文都触到长度地板、输出仍超预算」时触发的，提高结果数会让它更容易被够到——修好之前提高结果数是危险的，现在已经修好，但结论不变。

**没有把 `language` / `region` 做成工具参数。** 上游把「只有一个窄工具」写进了 README 当卖点，这是跟着摘取一起过来的设计前提，不由本副本单方面推翻。做成环境变量既满足了需求，也没有稀释这个前提。

**~~没有新增 news / images / videos / classic 工具。~~ 这条已被推翻（2026-08-31，用户裁定）。** 原因见下一节。

**没有暴露 `contentTier`。** 该字段区分 standard / entitled / premium，premium 需计费——但本副本无从知道使用者的账号情况，暴露了也无从解读。留待用户决定。

**~~删掉 `item.snippet` 回退分支。~~ 这条已在 2026-09-01 的重构中反转。** 原先的取向是「保留 + 加注释」，理由是 ghc-api 透传、上游若新增字段插件今天就能收到。重构取消了向后兼容负担，而官方文档逐字写明 v3 Web Search **不返回** `snippet`，所以那是一段**有文档依据的死代码**，留着只会让读者以为它是个真实的备选字段。现在 web 垂类只读 `content`。**代价说清楚**：如果微软哪天真的开始返回 `snippet`，这个插件不会自动捡起来，得改代码。

**没有暴露 `location`。** 接口有这个参数（格式 `lat:<float>;long:<float>`，不指定时由服务端从 query 推断）。不做的理由是：它是地理定位旋钮，做成环境变量意味着整个会话固定在一个坐标上，而真正有用的场景（「附近的……」）是逐次不同的，那又与「保持窄工具」冲突。**登记在此，是因为它确实有实际用途，不该被静默砍掉；要不要做请用户裁决。**

**没有改 `readInteger` 的钳制策略为启动即失败。** 那会改变既有契约、可能让 server 起不来；改为发出警告，既可诊断又不改变行为。

**没有校验 `LANGUAGE` 与 `REGION` 的取值。** 见上一节的说明：合法集合是一份未随插件携带的外部清单，误拒比误传更糟。

## 全部 v3 端点搬进 MCP（2026-08-31）

**这是与上游作者的一次架构分道，由用户裁定。**

ghc-api 的 PR #47（`feat/webiq-all-v3-apis`，2026-08-17 合并）把该代理从「一个搜索端点」扩张成完整的 Web IQ 网关：6 个 REST 路径全部透传，**外加把微软自己的 Streamable HTTP MCP server 也透传出来**（`GET|POST|DELETE /v3/mcp`）。它的 README 因此写道：任何 MCP 客户端直接连 `http://localhost:8313/v3/mcp` 就能用，代理会补上密钥。也就是说，在 sxwxs 的设计里，「把 Web IQ 接进 MCP 客户端」的答案是**让代理去当 MCP 网关**。

用户的裁定是相反的：**Web IQ 的支持面都放在这个 MCP 插件里**，ghc-api 只当密钥托管的哑跳板。

不走透传路线的理由是具体的，不是风格偏好。微软文档给出的默认值是 `contentFormat: html`、`maxLength: 10000`、`maxResults: 10`——走透传，一次搜索最坏会把约 10 万字符的 HTML 灌进上下文窗口。本插件的 48 KiB 输出预算、`passage` 默认、「URL 原样或丢弃」、不可信数据框定、JSON Lines、以及为 Claude Code 写的工具描述，在透传下全部失效。（这几个默认值来自官方文档的字面记载，不是实测。）

落地形态由用户在两个岔口上定：**工具面做成 `webiq_search(query, vertical?, max_results?)` 加 `webiq_browse` 两个工具**（而不是每个垂类一个），**六个端点全部实现**，**各垂类特有参数不暴露**。随后用户补充：**做成插件配置、按需启用**。

我据此把默认值定为「只启用 `web` 垂类」，理由是零回归——默认配置产出的工具 schema 与不支持多垂类时逐字相同（有测试钉住这一点）。这与本插件既有的取向一致：`language`、`region`、`safeSearch` 也都是默认不发送。**这个默认值是我定的，不是用户裁的。**

实现上的几个要点：

- **请求体按垂类构造，只发该垂类文档化的字段。** news 无 `safeSearch`；images 与 videos 无 `contentFormat` 与 `maxLength`；classic 用 `maxAnswerTypes` 而非 `maxResults`，因此不发 `maxResults`。ghc-api 是原样转发的透明代理，多发一个字段由微软判错。
- **classic 的行允许没有 URL。** 时区、祈祷时间这类答案类型不是可引用的网页；其余垂类仍遵守「URL 不可用就整条丢弃」。
- **classic 只有 4 / 9 种答案类型有公开字段清单**，其余按通用方式归一化，所以那些行会更单薄。这是接口的事实，不是实现偷懒。
- **端点派生从 browse 一处推广到所有服务**，fail-closed 规则不变。有意思的是这条规则与 sxwxs 在 `endpoint_for` 里的做法独立收敛了，连理由都一样：猜错上游会花掉真实配额。

### 由此带来的新依赖

**`webiq_browse` 与 `web` 之外的所有垂类都要求 ghc-api 带有 PR #47。** 在那之前该代理只有 `/v3/search/web` 一个路由，其余路径会返回 Flask 的 404。默认配置（只有 `web` 垂类、抓取虽注册但不调用）不受影响。这一条已写进 README。

## 完全重构（2026-09-01）

用户裁定：**这个插件没有任何向后兼容的负担**，据此做一次彻底重构，目标是结构、性能与易用性的最佳实践。版本因此进到 `1.0.0`。

**结构。** 单个 1089 行的 `src/webiq-client.ts` 拆成 11 个单一职责模块（字节原语、URL 政策、渲染与预算、上游错误、传输、垂类契约、配置、搜索、抓取、MCP 面、入口）。最要紧的两处不是搬家：

- **搜索与抓取的预算算术合并成一份。** 它们原本各有一份，然后漂了——其中一份多算了一个从未写出的换行，于是恰好填满剩余空间的记录会让输出超限 1 字节。
- **每个垂类的请求构造与响应归一化写在同一处。** 原本请求侧在 `verticals.ts`、响应侧在客户端的 `normalizeItem` 里，这是「有人给表加了字段却没动映射器」的标准配方。

**性能。** 热点在渲染器的截断路径：`byteLength` **每次调用都新建一个 `TextEncoder`**，而 `truncateUtf8` 对每个字符调一次，还用 `output += character` 逐字符拼串——一段 20000 字符的正文就是两万次编码器分配加二次方的字符串拼接。改为 `Buffer.byteLength`（只量不编码）、码点宽度用算术、末尾只切一次；`fitRecord` 从「反复折半重渲染」改为按剩余字节预算首次估算、每轮至少缩减实际溢出量；`safeJson` 先 `test` 再 `replace`。实测（`node --experimental-strip-types` 基准，中位值）：

| 场景 | 重构前 | 重构后 |
| --- | --- | --- |
| 默认预算 / 10 条 / 20000 字符（触发截断） | 5.72 ms/op | **0.268 ms/op** |
| 小预算 2000 字节 / 10 条 / 20000 字符 | 1.27 ms/op | 0.234 ms/op |
| 默认预算 / 5 条 / 3000 字符（无截断） | 0.223 ms/op | 0.099 ms/op |
| 纯 ASCII | 0.085 ms/op | 0.048 ms/op |

**易用性。**

- 新增可选的 `config.json`（插件根目录，不入库，随包 `config.example.json`），环境变量压过它。理由是给 Claude Code 启动的 MCP server 设环境变量很别扭——要么写进 shell profile，要么改插件自己的 `.mcp.json`——而插件目录下的一个文件就只是一个文件。这与本机 `ghc-api-proxy-helper` 的做法一致。
- **配置警告会报出值实际来自哪里**（`config.json <键>` 还是某个环境变量），读者不必猜该改哪儿。
- **启动失败时打一行可读的错误消息**（外加一行「设 `CLAUDE_WEBIQ_DEBUG=1` 看完整栈」的提示），不再糊一屏栈。
- 新增 `docs/architecture.md`，把「维护者不能打破的不变量」逐条写下来——多数是踩出来的。
- README 重排：快速上手三步放最前，深层材料下沉到 `docs/`。

**刻意没做配置热重载。** 工具 schema 在注册时由 `verticals` 决定、之后无法改变，所以「改完立即生效」只能是半真的承诺，而关于配置的半真承诺比没有承诺更糟。文档明说要重启。

**测试随之重组**，按源模块划分为 9 个文件（`text` / `source-url` / `render` / `settings` / `search` / `browse` / `transport` / `server` / `bundle`），共 99 条。划分不是严格一一对应，理由见 `architecture.md` 的「测试布局」。所有会触达渲染器预算循环的断言都在可被杀死的子进程里跑，且其 fixture 定义在受 TypeScript 检查的 `tests/fixtures.ts` 而非模板字符串里。

**一个运行时约束值得记下来**：Node 的类型剥离不支持 TypeScript 的参数属性（`constructor(private readonly x: T)`），那是会生成代码的语法。两个类因此都用显式字段声明。这是跑测试时发现的，不是读文档读来的。

## 这份副本没有验证过什么

**从未对真实的 Microsoft Web IQ 或运行中的 ghc-api 发过一次请求。** 摘取与改造全程，本机 `127.0.0.1:8313` 与 WSL 宿主 `172.29.240.1:8313` 都连不上。所有接口事实来自 <https://webiq.microsoft.ai/documentation/> 与 ghc-api 源码，属于「文档/源码这么写」，不是「见过真实响应」。运行层面的验证全部是对桩服务器做的。

因此以下都还是待验项：真实响应里各字段的实际出现率、`liveCrawl` 的真实行为与 202 的发生频率、上游是否接受 `language` / `region` / `safeSearch`、browse 在真实索引覆盖率下 404 有多常见，**以及 news / images / videos / classic 四个垂类的真实响应形状——它们的归一化逻辑完全建立在官方文档的字段清单上，一次真实调用都没跑过**。
