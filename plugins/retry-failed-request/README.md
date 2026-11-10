# retry-failed-request

一个 Claude Code mod（在 Claude Code 的 hooks worker 里运行的 ES 模块）：模型请求失败、模型没有任何输出、且状态码在名单里（默认只有 422）或错误原文匹配（默认是代理报的两种上游断流）时，在同一个 step 里原样补发，让主循环或 subagent 接着跑，而不是整轮以 API 错误结束。

起因是经 ghc-api-proxy 访问 Copilot 后端时频繁出现的 `API Error: 422 The request was blocked by the content safety policy.`（这句原文不在 Claude Code 二进制里，是上游返回的真 HTTP 422，Claude Code 只是把它包成一条 `<synthetic>` 助手消息）：这条 422 多为误杀，原样重发通常就能过，但 Claude Code 不会替你重发它，subagent 和工作流 agent 尤其容易因此整段作废。

后来补上了同一路径上的另一类失败：loki-ghcp-proxy 在上游流提前断开时，以 HTTP 200 打开流、流里只放一个 `error` 事件，报 `Upstream stream ended before message_stop; partial output may have been produced.` 或 `Upstream stream transport failure: ...`（截至 2026-11-10，会话记录里各出现三十余次）。代理留档的几次失败里，上游断流时还没有任何内容转给客户端，Claude Code 这边是「失败且无输出」，原样重发即可；Claude Code 同样不会替你重发。若断流发生在内容已经转出之后，按下面的规则原样交还。Claude Code 默认会在流出错时自己退回非流式重发一次，那时本 mod 不必出手；用户在两个平台的 `settings.json` 里都设了 `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1`，断流因此直接报错，由本 mod 接手。

## 行为

- 挂在 `turn.step` 上：主循环、subagent（Agent 工具）和动态 workflow（Workflow 工具）里 agent 的每次模型请求都经过它，三者都实测过。
- 只补发状态码在 `retryStatuses` 里、或错误原文匹配 `retryErrors` 的失败；其余失败（400 prompt too long、429、5xx、401、断网）原样交还，和没装这个 mod 时一样。已经吐出文本、思考或工具调用之后才失败的，也原样交还：已显示的内容收不回来，补发会让对话里出现重复的半截回答。引擎自己退避重试时的进度行照常显示，最多晚一个退避间隔（见下一节）。
- 失败那次的错误消息被扣住不放出，补发成功后对话里不留错误行，只在对话里多一行灰字（不发给模型）说明补发了几次；补发进行中，状态行显示状态码和进度，几个循环同时补发时各占一段。
- 补发前的等待是带 full jitter 的指数退避：上限从 100 ms 起翻倍、封顶 3000 ms（100、200、400、800、1600、3000、3000……），每次在 `[0, 上限)` 里均匀取。一个 workflow 里几十个 agent 常被同一波拦截一起打下来，不加抖动就会在同一时刻一起补发；均匀取值把它们摊开，期望等待也只有上限的一半。
- 两层 hook：引擎给每次 hook 派发 10 s 预算（引擎常量），`$.clock.sleep` 计入其中，所以补发前的等待不能放在重试循环里。上层 hook（先注册）是重试循环，只在等状态码记录时睡至多 100 ms；它每调一次 `next(e)`，下层 hook（后注册）就被重新派发一次、拿到全新的预算，由它在放行请求前睡完这次的等待。上层等待 `next(e)` 期间预算时钟是停的。下层的 matcher `{ turnId: /^/ }` 恒真，只为满足「同一事件不能注册两个无 matcher 的 hook」。
- 用户中断（Esc）时立刻停止补发，这一步按中断结束；补发过的话，对话里多一行「补发 N 次后被中断」。

## 状态码与错误原文从哪来

`turn.step` 本身拿不到状态码和原文：失败只表现为一个不透明的 engine chunk（引擎合成的 "API Error: ..." 消息）加上一个 `stopReason`/`usage` 都为 null 的结果。状态码来自遥测的 collector 流：

- 引擎在放出那个 engine chunk 之前，先发一条 `api_error` 记录，带 `error` 原文；HTTP 层的失败还带 `status_code`，流中途的 `error` 事件不带（2.1.322 实测），这类只能按原文认。subagent 和 workflow agent 的记录还带 `agent_id`，与 `turn.step` 的 `e.agentId` 相同，主循环的不带。原文截到 300 字符再存。
- 本 mod 的 `telemetry.log { to: 'collector', event: 'api_error' }` hook 按循环（`agent_id`，缺省为主循环）记下最近一条，只读不改；`turn.step` 发现「失败且无输出」时，用本次尝试的那条记录的状态码来判断。记录还没到就等它：记下记录的那一刻直接叫醒这一步，100 ms 只是上限，不会每次都睡满（外层插件把记录拖慢 50 ms 时，实测两次失败之间少等约 50 ms）。每一步不论怎么结束（成功、交还、中断、下游抛错），都丢掉这一步期间记下、没用上的记录，并清掉这个循环的状态行，所以表的大小跟着同时在跑的循环数走，不随会话里出过错的 agent 个数累积。例外是这一步结束之后才到的记录，它会留到同一循环下一次出错时被覆盖；这要外层插件把记录拖过 100 ms 以上才会发生。补发次数、并发循环数都不设上限。
- 这条记录到达本 mod 的时刻不保证早于错误消息：外层另有插件挂 collector 时，记录要先过它的 hook，实测这时错误消息先到。所以扣不扣不看记录：失败的尝试里错误消息总是最后一个 engine chunk，`turn.step` 在第一个文本、思考或工具调用 chunk 出现之前，只扣住最近一个 engine chunk，下一个 chunk 到了再放出它。引擎自己退避重试时的进度行因此最多晚一个退避间隔显示，而错误消息总能扣住。第一个真输出出现之后，这次尝试已不可能是「失败且无输出」，其余 chunk 用 `yield*` 原生委托，不再逐个经手：每次模型请求的绝大部分 chunk 只多一层委托的开销。
- 这条记录不受 `CLAUDE_CODE_ENABLE_TELEMETRY` 影响：关着也照样派发给 hook，不需要开 OTel，也不会往外发任何数据。
- `anthropic` 流（`tengu_*` 事件、`telemetry.mark`）只对内置插件开放，第三方 mod 挂上去会被 `claude plugin validate` 拒绝加载，所以不用它。
- 引擎遇到 422 自己会先换几种形态重发（去掉某个 beta、去掉 deferred tools），这几次不单独发 `api_error`：一次失败的 step 只有一条记录。所以这里的每一次补发，在引擎内部是好几个 HTTP 请求，个数随平台而变（2026-11 用 2.1.322 实测：Linux 上 2–3 个，Windows 上 5–6 个）。流中途的 `error` 事件引擎不换形态重发，一次补发就是一个请求。
- 始终没等到记录（引擎改版之类）时不补发，交还原错误，并留一行灰字「没拿到它的状态码」。

`session.append` 读得到错误行的原文，但它在 `turn.step` 整个返回之后才触发，那时错误行已经记进对话，不能用来决定是否补发。

## 配置

在 `/config` 里改，或写在 `settings.json` 的 `pluginConfigs["retry-failed-request@my-marketplace"].options`：

| 选项 | 默认 | 含义 |
|---|---|---|
| `maxRetries` | 20 | 一次失败的请求最多补发几次，非负整数；0 关闭本插件 |
| `retryStatuses` | `"422"` | 逗号或空白分隔的三位 HTTP 状态码，状态码在其中的失败补发；留空则不按状态码补发 |
| `retryErrors` | `"Upstream stream ended before message_stop\|Upstream stream transport failure"` | 匹配错误原文的正则（JavaScript 语法，区分大小写），用于没有状态码的失败（流中途的 `error` 事件）；留空则不按原文补发 |

`retryStatuses` 与 `retryErrors` 都留空时插件不挂任何 hook。三项写错（负数、小数、`422;429` 之类解析不了的片段、不合法的正则）时插件拒绝加载，不会悄悄带着空名单运行。原因记在调试日志里（`claude --debug`），形如 `retry-failed-request: hooks module did not load: retryStatuses 应为逗号分隔的三位状态码，无法解析：422;429`；平常的会话界面里不显示。

## 开发

- 插件从 `~/.claude/my` 这个目录 marketplace 就地读取：改完运行 `/reload-plugins` 即生效，不必重装。
- 类型检查：取 plugin-authoring 技能目录里 `types/claude-code.d.ts` 头部给出的 `tsconfig.json`，放在本目录之外，`files` 列上该类型文件和 `hooks/register.ts`，再 `bunx --bun --package typescript@5 tsc --project <该文件>`；技能目录随 Claude Code 版本变化，路径要跟着改。不要为此用 `--plugin-dir` 把本目录加载进交互会话：引擎会往 `.claude-plugin/types/` 铺文件，插件已启用时还会挂上两层补发。
- 端到端验证：`tests/e2e.sh <失败次数> <422|ptl|401|529> [prompt]`，Linux、macOS、Windows（Git Bash）同一份脚本。依赖只有 bash 5.1+、Python 3.9+ 和 PATH 上的 `claude`，不需要 curl、rg、GNU `timeout`。bash 不够新时脚本开头就报错退出，不为旧 bash 换写法；macOS 自带的 `/bin/bash` 是 3.2，要先 `brew install bash`，并让它在 PATH 上排在 `/bin` 前面。
  - 它起一个 `tests/fake-backend.py`（假 Anthropic 后端，注入方式由参数给定），跑完关掉；端口（默认 18422，`E2E_PORT` 可换）被占用时直接退出，不会和占着端口的进程共用它。WSL 用 mirrored 网络时，WSL 里刚用过的端口在 Windows 一侧会暂时绑不上，这时换一个端口即可。
  - 用隔离设置跑一次 `claude -p`，再由 `tests/report.py` 汇总后端收到的请求和 mod 的灰字。不设内存上限；挂死由脚本自带的看门狗兜底，默认 110 s 后结束 claude 并以 124 退出，`E2E_TIMEOUT` 可调，0 表示不限时。退出码就是 claude 的退出码。
  - 产物写在 `${TMPDIR:-/tmp}/retry-failed-request-e2e/`，Windows 上即 `%TEMP%\retry-failed-request-e2e\`，`E2E_OUT` 可改，不进插件目录。
  - prompt 用 `say PROBE-SUB` / `say PROBE-WF` 测 subagent / workflow agent，后者要 `EXTRA=--dangerously-skip-permissions`；其余开关见脚本头部。常用的几条（「补发几次」随平台而变，见上文「状态码从哪来」）：

  | 命令 | 预期 |
  |---|---|
  | `tests/e2e.sh 6 422` | 补发 1–2 次后成功，输出 PONG |
  | `tests/e2e.sh 999 ptl` | 后端只收到 1 个请求，交还 prompt too long，退出码 1 |
  | `tests/e2e.sh 2 cut` | 流里只有 `error` 事件、没有状态码，按原文补发 2 次后成功，输出 PONG |
  | `tests/e2e.sh 2 cut-partial` | 先吐了文本再断流，不补发，后端只收到 1 个请求，退出码 1 |
  | `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=0 tests/e2e.sh 2 cut` | Claude Code 自己退回非流式重发一次就成功，本 mod 不出手（脚本默认把这个变量设为 1，与用户的配置一致） |
  | `tests/e2e.sh 9999 422` | 补发 20 次后交还，约 30 s（等待带抖动，每次不同），退出码 1 |
  | `tests/e2e.sh 6 422 "say PROBE-SUB"` | subagent 补发 1–2 次后成功，输出 DONE |
  | `E2E_TIMEOUT=3 tests/e2e.sh 9999 422` | 3 s 时看门狗结束 claude，退出码 124 |
  | `EXTRA="--plugin-dir $PWD/tests/slow-collector" tests/e2e.sh 6 422` | 记录晚到约 50 ms，仍按状态码补发成功 |
  | 同上，再加 `--settings` 把 `pluginConfigs["slow-collector@inline"].options.delayMs` 设为 150 | 记录晚于 100 ms 上限，交还原错误并留一行「没拿到它的状态码」，退出码 1 |

  `tests/slow-collector/` 是测试夹具，不是要安装的插件：一个把 collector 流上的 `api_error` 记录压住 `delayMs`（默认 50）再往下传的 mod，模拟「外层另有插件挂 collector」。`EXTRA` 在命令行上排在本 mod 之前，经它 `--plugin-dir` 加载的插件因此在 hook 链上处于外层，先于本 mod 看到事件；调试日志里形如 `hooks module slow-collector@inline, retry-failed-request@inline telemetry.log settled in …` 的行就是链的顺序。
