# Capabilities — what an enhanced client gets over the stock adapter / 能力——增强客户端相比官方适配器多得到什么

The one-line purpose: this page is the tour of the *fidelity and control* surfaces claude-acp adds on top of standard ACP — everything the stock `@agentclientprotocol/claude-agent-acp` drops or can't express. Each surface below is **additive and neutral-safe**: a client that reads none of it still gets correct, complete standard ACP.

一句话目的:本页是 claude-acp 在标准 ACP 之上新增的**保真与控制**面的导览——官方 `@agentclientprotocol/claude-agent-acp` 丢弃或无法表达的一切。下列每个面都是**附加且对中立客户端安全**的:一个完全不读它们的客户端仍会得到正确、完整的标准 ACP。

**When to use this page.** You are writing an *enhanced* ACP client (or configuring one, like a custom editor integration) and want to know which richer signals and turn-control affordances are on the wire, how to consume them, and where the authoritative design lives. If you only want to run the agent, start at [Getting started](getting-started.md); for the flat env index see [Configuration reference](configuration.md).

**何时看本页。** 你在编写一个*增强*型 ACP 客户端(或配置一个,如自定义编辑器集成),想知道线上有哪些更丰富的信号与轮次控制能力、如何消费它们、权威设计在哪。若你只想跑起智能体,请从 [Getting started](getting-started.md) 开始;扁平的环境变量索引见 [Configuration reference](configuration.md)。

All enrichment rides one of two channels — the `_meta.claudeCode` vendor root on a frame/response, or the `_claude/event` notification — and is **versioned** by `enhanced.version` (currently `4`). A neutral client that never reads either is unaffected. The shared TypeScript types are [`../../src/meta-schema.ts`](../../src/meta-schema.ts); the bundled reference helper (`import … from "claude-acp"`) is the concrete consumer.

一切增强都走两条通道之一——帧/响应上的 `_meta.claudeCode` 供应商根,或 `_claude/event` 通知——并由 `enhanced.version`(当前为 `4`)**版本化**。不读这两者的中立客户端不受影响。共享 TypeScript 类型见 [`../../src/meta-schema.ts`](../../src/meta-schema.ts);随包发布的参考辅助库(`import … from "claude-acp"`)是其具体消费者。

## 1. Rich usage / cost — `usage_update._meta.claudeCode.usage` / 富用量与成本

**What it is.** The stock adapter collapses Claude's usage vector onto ACP's `usage_update.{used, size, cost}`. The fork keeps those native fields correct *and* adds the fuller vector under `_meta`, **split by availability**: a mid-stream `usage_update` carries the token counts (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `model`, `final: false`); the turn-final one adds `total_cost_usd`, `service_tier`, `inference_geo`, and a `perModel` breakdown (`final: true`).

**这是什么。** 官方适配器把 Claude 的用量向量压成 ACP 的 `usage_update.{used, size, cost}`。fork 保持这些原生字段正确,**并**在 `_meta` 下补上更完整的向量,**按可得性拆分**:流式中途的 `usage_update` 带 token 计数(`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`model`、`final: false`);轮末那条再补 `total_cost_usd`、`service_tier`、`inference_geo` 与 `perModel` 分项(`final: true`)。

**What's recovered vs the stock:** the *streaming* breakdown, the *per-model* split, and the *ungated* cost — the stock suppresses cost when a turn had no assistant usage frames; the fork always emits it. (The *turn-total* cache split already reaches neutral clients via the `session/prompt` response `usage`, so it is not the recovered value here.)

**相比官方恢复了什么:** *流式*分项、*按模型*拆分、以及*未被门控的*成本——官方在一轮没有 assistant 用量帧时会抑制成本,fork 则总是发出。(*轮总*缓存拆分本就经 `session/prompt` 响应的 `usage` 抵达中立客户端,故不在此处的「恢复值」之列。)

**How a client uses it.**

```ts
import { decodeUsageMeta, summarizeTurn } from "claude-acp";

// On each usage_update frame:
const usage = decodeUsageMeta(frame);       // { final, model, total_cost_usd?, perModel?, … } | undefined
// Or roll a whole turn's frames into one display line:
const line = summarizeTurn(framesThisTurn); // "usage(final) … cost $0.0216 · standard/global · models: …"
```

**See also / 参见:** field-by-field schema — [`../meta-schema-reference.md`](../meta-schema-reference.md) (§ Usage / cost); the encoding rationale (why Tier-2 dual-fill) — [`../enrichment-encoding.md`](../enrichment-encoding.md).

## 2. Event / tool / data-loss fidelity recovered / 恢复的事件、工具与数据丢失保真

**What it is.** The stock adapter no-ops ~38 `system` subtypes and narrows Claude's open tool set onto ACP's 9 `ToolKind`s. The fork recovers three classes:

**这是什么。** 官方适配器把约 38 个 `system` 子类型当 no-op 丢弃,并把 Claude 的开放工具集收窄到 ACP 的 9 个 `ToolKind`。fork 恢复了三类:

- **Dropped `system` subtypes → events.** User-relevant ones (`notification`, `mirror_error`, `rate_limit`) ride a **gated `agent_message_chunk`** (Tier 4) so even neutral clients see a chat line, with the structured event on the same frame's `_meta.claudeCode.event`. Crucially, `mirror_error` is surfaced as a **data-loss warning** the stock silently swallows. The rest (`hook_*`, `api_retry`, `task_*`, `model_refusal_fallback`, …) ride a standalone `_claude/event` notification (Tier 3), off the `session/update` stream so neutral clients aren't spammed.
- **被丢弃的 `system` 子类型 → 事件。** 与用户相关的(`notification`、`mirror_error`、`rate_limit`)搭在**受门控的 `agent_message_chunk`**(Tier 4)上,让中立客户端也看到一行聊天,结构化事件放在同帧的 `_meta.claudeCode.event`。关键在于 `mirror_error` 被呈现为官方悄悄吞掉的**数据丢失警告**。其余(`hook_*`、`api_retry`、`task_*`、`model_refusal_fallback`……)搭在独立的 `_claude/event` 通知(Tier 3)上,位于 `session/update` 流之外,故不打扰中立客户端。
- **Tool intent → `_meta.claudeCode.toolName`.** Every `tool_call`/`tool_call_update` carries the real Claude tool name so intent survives ACP's ToolKind narrowing; the fork also maps `Bash rm/mv` → the `delete`/`move` ToolKinds the stock never emits.
- **工具意图 → `_meta.claudeCode.toolName`。** 每个 `tool_call`/`tool_call_update` 都带真实 Claude 工具名,使意图在 ACP 的 ToolKind 收窄中存活;fork 还把 `Bash rm/mv` 映到官方从不发出的 `delete`/`move` ToolKind。
- **Structured tool results → `_meta.claudeCode.content` + native ContentBlocks.** The SDK's per-tool structured result (`WebFetchOutput`, `BashOutput`, …) passes through losslessly under `_meta`; a few ACP-expressible kinds (Read image, WebFetch page → `resource`, Bash fencing) are additionally emitted as **native ACP ContentBlocks** so neutral clients render them. `rawOutput` stays the neutral floor in every case.
- **结构化工具结果 → `_meta.claudeCode.content` + 原生 ContentBlocks。** SDK 的逐工具结构化结果(`WebFetchOutput`、`BashOutput`……)在 `_meta` 下无损透传;少数 ACP 可表达的种类(Read 图像、WebFetch 页面 → `resource`、Bash 围栏)另作为**原生 ACP ContentBlocks** 发出,让中立客户端能渲染。`rawOutput` 在任何情况下都是中立底线。

**How a client uses it.**

```ts
import { decodeEventMeta, decodeEventNotification, decodeContentMeta, contentResultText } from "claude-acp";

const ev4 = decodeEventMeta(frame);              // Tier-4 event on a chat chunk (e.g. mirror_error data-loss)
const ev3 = decodeEventNotification(notifParams);// Tier-3 event on a `_claude/event` notification
const c   = decodeContentMeta(frame);            // structured tool result | undefined
const body = c && contentResultText(c);          // pull the text body out of a known tool
```

**See also / 参见:** [`../meta-schema-reference.md`](../meta-schema-reference.md) (§ Events, § Tools, § Structured tool content, § Native ContentBlocks); the tiered scheme + its losses — [`../enrichment-encoding.md`](../enrichment-encoding.md).

## 3. Steering · setModel · forced interrupt / 引导 · 切模型 · 强制中断

**What it is.** The long-lived `Query` handle unlocks live turn control. A `session/prompt` that arrives **while a turn is in flight is not rejected** — it is pushed onto the live input and real `claude` decides steer-vs-FIFO. Plus a mid-session model switch and a forced interrupt.

**这是什么。** 长命 `Query` 句柄解锁了实时轮次控制。一个在**某轮进行中途**到达的 `session/prompt` **不会被拒绝**——它被推入实时输入,由真 `claude` 决定「引导」还是「排队(FIFO)」。外加会话中途切模型与强制中断。

**How a client uses it — the three affordances + the warts to handle:**

**客户端如何使用——三种能力 + 要处理的「疣」:**

- **Steering / queueing.** A tool-using turn is steered mid-boundary (the earlier turn settles `cancelled` + `_meta.claudeCode.steered`); an atomic turn sequences the follow-up FIFO. **B1 (unpredictable):** the *same* action (a 2nd prompt while busy) settles the earlier prompt as `end_turn` OR `cancelled`+steered depending on whether `claude` was mid-tool — handle both. **B2:** merged usage is attributed to the superseding turn; the superseded turn reports no usage. `stopReason` stays the standard `"cancelled"` (a neutral client sees a valid cancel).
- **引导 / 排队。** tool 轮被中途 steer(前一轮 settle `cancelled` + `_meta.claudeCode.steered`);原子轮把后续按 FIFO 排队。**B1(不可预测):** *同一个*动作(忙时发第二个 prompt)会把先前 prompt 结算成 `end_turn` **或** `cancelled`+steered,取决于 `claude` 当时是否在工具中途——两种都要处理。**B2:** 合并用量归属到「取而代之」的轮次;被取代轮不报用量。`stopReason` 保持标准 `"cancelled"`(中立客户端看到一次合法取消)。
- **setModel.** Switch the model mid-session via the ACP `session/set_config_option` "model" config option — advertised via a `config_option_update` after the first prompt, if the client advertised `clientCapabilities.session.configOptions`. Takes effect on the NEXT turn.
- **setModel。** 经 ACP `session/set_config_option` 的「model」配置项在会话中途切模型——若客户端声明了 `clientCapabilities.session.configOptions`,则在首个 prompt 后经 `config_option_update` 通告。在**下一轮**生效。
- **Forced interrupt-and-redirect.** Attach `_meta.claudeCode.interrupt: true` to a prompt to stop the current turn NOW (don't wait for a tool boundary) then run the new prompt — the interrupted turn settles a plain `cancelled`, NOT steered.
- **强制中断并改向。** 给 prompt 附上 `_meta.claudeCode.interrupt: true`,立即停止当前轮(不等工具边界)再跑新 prompt——被中断轮结算为普通 `cancelled`,**非** steered。

```ts
import { decodeSteered, isSteeredResponse } from "claude-acp";

const steered = decodeSteered(promptResponse); // { steered: true; byPromptUuid?; … } | undefined
```

**See also / 参见:** the as-built turn-state machine, gate split, orphan bookkeeping, wire contract — [`../steering-setmodel-as-built.md`](../steering-setmodel-as-built.md).

## 4. Rewind / fork-by-message (gap 8) / 按消息回退与分叉

**What it is.** An enhanced client can **rewind or fork a session to an earlier message** — the last v1.1 fidelity gap. Whole-session `load`/`fork`/`resume` are STANDARD ACP; the by-message point can't fit a standard request, so it rides in `_meta.claudeCode.rewind` on the standard `session/fork` (→ fork-to-new at that message) or `session/resume` (→ in-place truncation on the next prompt) request.

**这是什么。** 增强客户端能把会话**回退或分叉到更早的某条消息**——v1.1 最后一个保真度缺口。整会话 `load`/`fork`/`resume` 是标准 ACP;按消息落点装不进标准请求,故搭在标准 `session/fork`(→ 在该消息处 fork-to-new)或 `session/resume`(→ 下一个 prompt 原地截断)请求的 `_meta.claudeCode.rewind` 上。

**How a client uses it.** Add the by-message point to an otherwise-standard request; a neutral client omits it and gets a whole-session fork / plain resume. The `messageId` is one the client saw on an `agent_message_chunk`/`agent_thought_chunk` frame; the agent resolves it to the SDK uuid via a persistent per-session map.

**客户端如何使用。** 在一个原本标准的请求上加按消息落点;中立客户端省略它、得到整会话 fork / 普通 resume。`messageId` 是客户端在某个 `agent_message_chunk`/`agent_thought_chunk` 帧上看到的;智能体经持久的 per-session 映射把它解析成 SDK uuid。

```jsonc
// session/fork request params
{ "sessionId": "…", "cwd": "/abs/path",
  "_meta": { "claudeCode": { "rewind": {
    "messageId": "msg_…",   // an ACP messageId the client saw on an agent chunk frame
    "rewindFiles": false    // also rewind tracked files — DEFERRED (rejected for now)
  } } } }
```

Capabilities advertised in `initialize`: `loadSession: true`, `sessionCapabilities: { fork: {}, resume: {} }`, and `_meta.claudeCode.enhanced.rewind: true`. Decode the client-side request type as `ClaudeRequestMeta` / `ClaudeRewindRequest` (exported from the package). File-state rewind (`rewindFiles: true`) is deferred.

`initialize` 广告的能力:`loadSession: true`、`sessionCapabilities: { fork: {}, resume: {} }`、`_meta.claudeCode.enhanced.rewind: true`。客户端请求类型用 `ClaudeRequestMeta` / `ClaudeRewindRequest`(包已导出)解码。文件状态 rewind(`rewindFiles: true`)推迟。

**See also / 参见:** the as-built reference (loadSession replay, R1 id unification, deferred file rewind) — [`../gap-8-rewind-fork.md`](../gap-8-rewind-fork.md); the request-side `_meta` schema — [`../meta-schema-reference.md`](../meta-schema-reference.md) (§ Session rewind).

## 5. `_meta.claudeCode` extras, the reference helper & neutral compatibility / `_meta` 扩展、参考辅助库与中立兼容性

**What it is.** Beyond the four surfaces above, `_meta.claudeCode` also carries **subagent transparency** (`enhanced.subagent`: a Task subagent's inner tool calls are tagged with `parentToolUseId`/`agentType`/`taskId` so an enhanced client can group them), and a **Tier-0 raw backstop** (`emitRawSDKMessages` → `_claude/sdkMessage`, opt-in, the complete raw stream — lossless but unstructured and version-coupled).

**这是什么。** 除上述四个面外,`_meta.claudeCode` 还承载**子智能体透明化**(`enhanced.subagent`:Task 子智能体的内层工具调用被打上 `parentToolUseId`/`agentType`/`taskId` 标记,让增强客户端能分组),以及一个 **Tier-0 原始兜底**(`emitRawSDKMessages` → `_claude/sdkMessage`,opt-in,完整原始流——无损但无结构且版本耦合)。

**The shipped reference helper.** The package ships a typed, dependency-free reference client under [`../../src/helper/`](../../src/helper/), re-exported from `claude-acp`. It is the concrete consumer of the schema — adopt it directly or read it as the worked example for your own decoder:

**随附的参考辅助库。** 包在 [`../../src/helper/`](../../src/helper/) 下附带一个带类型、零依赖的参考客户端,从 `claude-acp` 再导出。它是 schema 的具体消费者——直接采用它,或把它当作你自写解码器的范例:

```ts
import {
  decodeUsageMeta, collectUsage, renderUsage, summarizeTurn,   // usage/cost
  decodeEventMeta, decodeEventNotification, renderEvent,        // events (Tier 3/4)
  decodeContentMeta, contentResultText,                         // structured tool content
  decodeSubagentMeta, isSubagentFrame,                          // subagent grouping
  decodeSteered, isSteeredResponse,                             // steering
} from "claude-acp";
```

**Neutral-client compatibility & drift.** Neutral compatibility is a **hard invariant**: every standard ACP field is correct on its own, all extras live only under `_meta.claudeCode` / `_claude/event`, and a client that strips all `_meta` still gets coherent, complete ACP (proven by `test/neutral-compat.test.ts`). The trade-off of *forking* the mapping is an **upstream-tracking tax**: the mapping is pinned to a `claude` build (`FIXTURE_CLAUDE_BUILD`); the agent detects the live build from `system:init` and logs a one-line **drift warning** to stderr when it differs. Re-verification per build is a maintainer task (the golden-fixture "drift suite").

**中立客户端兼容性与漂移。** 中立兼容性是一条**硬不变量**:每个标准 ACP 字段自身都正确,所有额外信息只存放在 `_meta.claudeCode` / `_claude/event` 之下,一个把 `_meta` 剥光的客户端仍得到自洽、完整的 ACP(由 `test/neutral-compat.test.ts` 证明)。*fork* 映射的代价是**跟踪上游的税**:映射被钉在某个 `claude` 构建(`FIXTURE_CLAUDE_BUILD`)上;智能体从 `system:init` 探测运行时构建,若不同则向 stderr 打一行**漂移警告**。每个构建的再验证是维护者任务(golden-fixture「漂移套件」)。

**See also / 参见:** the full enrichment contract — [`../meta-schema-reference.md`](../meta-schema-reference.md); the 6-tier encoding rule + honest loss account — [`../enrichment-encoding.md`](../enrichment-encoding.md); operating-side concerns — [Security & operations](security-and-operations.md).

## See also / 参见

- **Sibling feature pages:** [Web search](web-search.md) · [Below-SDK tap (Form-B shim)](below-sdk-tap.md) · [Telemetry](telemetry.md)
- **Design docs (authoritative):** [`../meta-schema-reference.md`](../meta-schema-reference.md) · [`../enrichment-encoding.md`](../enrichment-encoding.md) · [`../steering-setmodel-as-built.md`](../steering-setmodel-as-built.md) · [`../gap-8-rewind-fork.md`](../gap-8-rewind-fork.md)
- **Env reference:** [Configuration reference](configuration.md) — the complete grouped `CLAUDE_ACP_*` table.
