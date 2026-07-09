# Enrichment encoding — mapping Claude's rich info onto ACP (the scheme & its losses) / 增强编码——把 Claude 的丰富信息映射到 ACP（方案及其损失）

How the enhanced agent projects Claude's richer stream-json information onto ACP's narrower, vendor-neutral vocabulary **plus** the `_meta` extension channel — the "best scheme" we adopt, and an honest account of what is lost or traded off. Concrete field names are PoC-confirmed ([`../poc/RESULTS.md`](../poc/RESULTS.md)) / ACP-spec-confirmed ([`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)).

增强版 agent 如何把 Claude 更丰富的 stream-json 信息投射到 ACP 更窄的、厂商中立的词汇表**以及** `_meta` 扩展通道上——这是我们采用的「最佳方案」，以及对什么被损失或权衡掉的诚实交代。具体字段名经由 PoC 确认（[`../poc/RESULTS.md`](../poc/RESULTS.md)）/ ACP 规格确认（[`../../../exp/cc-internals/reports/acp-relationship.md`](../../../exp/cc-internals/reports/acp-relationship.md)）。

> **For how to consume enrichment as a client, see the usage guide → [`guide/capabilities.md`](guide/capabilities.md) + [`guide/meta-schema.md`](guide/meta-schema.md); this doc is the encoding rationale/tradeoffs.** / 作为客户端如何消费增强,见用法指南 → [`guide/capabilities.md`](guide/capabilities.md) + [`guide/meta-schema.md`](guide/meta-schema.md);本文是编码方案的取舍与理由。

## The core problem / 核心问题

ACP is a **fixed, vendor-neutral, editor-facing** vocabulary: a closed set of `session/update` variants, 9 `ToolKind`s, a fixed `ContentBlock` set, 5 `stopReason`s, and `usage_update{used, size, cost?{amount,currency}}`. Claude's stream-json is **open and Claude-specific**: per-model usage, cache economics, service tier/geo/speed, ~38 `system` subtypes, subagent trees, an open tool set, hook lifecycle, finer result subtypes. We are projecting a **larger space onto a smaller one + an ignorable sidecar (`_meta`)**. The art is choosing, per datum, *which* projection minimizes loss without ever breaking a neutral client.

ACP 是一套**固定、厂商中立、面向编辑器**的词汇表：一个封闭的 `session/update` 变体集合、9 种 `ToolKind`、一个固定的 `ContentBlock` 集合、5 种 `stopReason`，以及 `usage_update{used, size, cost?{amount,currency}}`。Claude 的 stream-json 则是**开放且 Claude 专属**的：per-model 用量、缓存经济学、service tier/geo/speed、约 38 种 `system` 子类型、subagent 树、一个开放的工具集、hook 生命周期、更细的 result 子类型。我们是在把一个**更大的空间投射到一个更小的空间 + 一个可忽略的旁路（`_meta`）**上。其中的艺术在于：对每个数据点，选择*哪一种*投射能在从不破坏中立 client 的前提下把损失降到最小。

## The scheme: a 6-tier encoding rule / 方案：一条 6 层编码规则

For each piece of information, pick the **highest tier that fits** (1 = most faithful for everyone):

对每一份信息，选**能容纳它的最高层**（1 = 对所有人最忠实）：

| Tier | Encoding | Use when | Who sees it |
|---|---|---|---|
| **1. Native** | a faithful ACP field exists | text, tokens→`used`, cost→`cost{amount,currency}`, tool→`tool_call`, plan, cancel | everyone |
| **2. Native + `_meta` (dual-fill)** | ACP field exists but is **lossy** | usage breakdown, stopReason detail, tool kind/intent | neutral gets best-effort; enhanced recovers full |
| **3. `_meta`-only event** | no native home, **enhanced-only** relevance | hook lifecycle, policy decisions, per-model split, subagent metadata | enhanced only |
| **4. Dual event (`_meta` + neutral chunk)** | no native home but **user**-relevant | `notification`, `mirror_error` (data loss), `rate_limit` | everyone (as a chat line) + enhanced (structured) |
| **5. Out-of-band sink** | **operator**-relevant, not editor | telemetry, audit | nobody on ACP (goes to file/OTEL/HTTP) |
| **6. Drop** | no value | signature-only/redacted thinking, keep_alive, internal frames | nobody |

Plus a **Tier 0 backstop**: `emitRawSDKMessages` → `_claude/sdkMessage` (PoC-proven, 19/19 msgs). A maximally-Claude-aware client can subscribe to the *complete* raw stream — lossless but unstructured and version-coupled. We offer it as opt-in, never as the default.

外加一个 **Tier 0 兜底**：`emitRawSDKMessages` → `_claude/sdkMessage`（已 PoC 验证，19/19 条消息）。一个最大程度理解 Claude 的 client 可以订阅*完整*的原始流——无损，但无结构且与版本耦合。我们把它作为可选项提供，绝不作为默认。

**Invariants (non-negotiable):**
- Never emit a **non-standard top-level field** a neutral client could choke on — extras live only under `_meta`.
- **Neutral correctness first**: the native ACP fields must be right on their own.
- `_meta.claudeCode.*` is **additive, optional, versioned** (`enhanced.version`); changing it is a breaking change for enhanced clients.
- **Gate noise**: not every internal event earns a neutral chunk (Tier 4 is selective).

**不变量（不可协商）：**
- 绝不发出一个中立 client 可能噎住的**非标准顶层字段**——额外内容只存在于 `_meta` 之下。
- **中立正确性优先**：原生 ACP 字段自身必须是对的。
- `_meta.claudeCode.*` 是**增量的、可选的、带版本的**（`enhanced.version`）；改动它对增强版 client 而言是一次破坏性变更。
- **对噪声设门控**：并非每个内部事件都值得一个中立 chunk（Tier 4 是有选择的）。

## Worked mappings / 逐项映射

- **Usage / cost** → Tier 2. Native: `usage_update.used` = context-occupancy proxy (`totalTokens`), `size` = context window, `cost = {amount: total_cost_usd, currency:"USD"}`. `_meta.claudeCode.usage` = the fuller vector — **but split by availability**: *mid-stream* (`usage_update` during the turn) only the token counts are known; the rest (`service_tier`, `inference_geo`, `speed`, `iterations`, `total_cost_usd`, per-model `modelUsage`, full `cache_creation`/`cache_read`) is **turn-final only** (`result`), so it rides the *final* `usage_update` / the prompt response, tagged `final:true`. Note the stock already exposes the cache split to neutral clients in the **`session/prompt` response `usage`** — so the recovered value here is the *streaming* breakdown + per-model + cost-ungating, not the turn-total cache split.
- **stopReason** → Tier 2. Native: collapse Claude's `result.subtype` onto the 5 ACP values (success→`end_turn`/`max_tokens`; `error_max_*`→`max_turn_requests`; cancelled→`cancelled`; refusal→`refusal`). `_meta.claudeCode.terminal` = `{subtype, is_error, api_error_status, stop_reason}` for the precise reason.
- **Dropped `system` subtypes** → Tier 3 or 4. Hook lifecycle / `model_refusal_fallback` → `_meta.claudeCode.event` (Tier 3). `notification` / `mirror_error` / `rate_limit_event` → Tier 4 (a gated `agent_message_chunk` *and* `_meta`).
- **Subagent (Task)** → Tier 3 (+native). Native: keep the parent `tool_call`. Surface child text/thinking as **nested content** under it, tagged `_meta.claudeCode.subagent{taskId,agentType}`.
- **Tools** → Tier 1/2. Map to the closest `ToolKind`; when the kind is approximate or the tool is an MCP/custom tool, keep `_meta.claudeCode.tool{realName, server}` so intent survives.
- **Content blocks** → Tier 1/2/6. Faithful blocks (text/image/diff) → native. `document`/`search_result`/web results → structured native where ACP allows, else a neutral text summary + `_meta.claudeCode.content` (Tier 2). `redacted_thinking`/signatures → drop (Tier 6).
- **Telemetry / audit** → Tier 5. Never on the ACP wire (operator data; would pollute the editor).

- **用量 / 成本** → Tier 2。原生：`usage_update.used` = 上下文占用的代理值（`totalTokens`），`size` = 上下文窗口，`cost = {amount: total_cost_usd, currency:"USD"}`。`_meta.claudeCode.usage` = 更完整的向量——**但按可用性拆分**：*流式中途*（turn 进行中的 `usage_update`）只知道 token 计数；其余（`service_tier`、`inference_geo`、`speed`、`iterations`、`total_cost_usd`、per-model 的 `modelUsage`、完整的 `cache_creation`/`cache_read`）**仅在 turn 终末可得**（`result`），因此它搭在*最终*的 `usage_update` / prompt 响应上，标记为 `final:true`。注意 stock 已经在 **`session/prompt` 响应的 `usage`** 里把缓存拆分暴露给了中立 client——所以这里恢复出的价值是*流式*拆分 + per-model + 解除成本门控，而非 turn 总量的缓存拆分。
- **stopReason** → Tier 2。原生：把 Claude 的 `result.subtype` 折叠到 5 个 ACP 值上（success→`end_turn`/`max_tokens`；`error_max_*`→`max_turn_requests`；cancelled→`cancelled`；refusal→`refusal`）。`_meta.claudeCode.terminal` = `{subtype, is_error, api_error_status, stop_reason}`，给出精确的原因。
- **被丢弃的 `system` 子类型** → Tier 3 或 4。Hook 生命周期 / `model_refusal_fallback` → `_meta.claudeCode.event`（Tier 3）。`notification` / `mirror_error` / `rate_limit_event` → Tier 4（一个受门控的 `agent_message_chunk` *以及* `_meta`）。
- **Subagent（Task）** → Tier 3（+ 原生）。原生：保留父级 `tool_call`。把子级的 text/thinking 作为其下的**嵌套内容**暴露出来，标记 `_meta.claudeCode.subagent{taskId,agentType}`。
- **工具** → Tier 1/2。映射到最接近的 `ToolKind`；当 kind 只是近似、或工具是 MCP/自定义工具时，保留 `_meta.claudeCode.tool{realName, server}`，从而让意图得以留存。
- **内容块** → Tier 1/2/6。忠实的块（text/image/diff）→ 原生。`document`/`search_result`/web 结果 → 在 ACP 允许处用结构化原生，否则用一个中立的文本摘要 + `_meta.claudeCode.content`（Tier 2）。`redacted_thinking`/签名 → 丢弃（Tier 6）。
- **遥测 / 审计** → Tier 5。绝不出现在 ACP wire 上（运维方数据；会污染编辑器）。

## Losses & trade-offs (the honest account) / 损失与取舍（诚实的账）

### A. Structural losses (impedance mismatch — unavoidable) / A. 结构性损失（阻抗失配——不可避免）
1. **Flattening for neutral clients.** In the streaming `usage_update`, a neutral client sees `used` as *one* number and `stopReason` as *one of five* — it **cannot** render per-model cost, the *streaming* cache breakdown, or the exact terminal reason. (The turn-total cache split *does* reach neutral clients via the `session/prompt` response `usage`; the loss is mid-stream + per-model + precise outcome.) The recovered fidelity exists only for `_meta`-aware clients → **a two-tier experience by construction**.
2. **Tool/content semantic narrowing.** Claude's open tool set and content types collapse onto 9 kinds + a fixed block set; MCP/custom tools degrade to `other`, exotic content to text. `_meta` preserves the truth but neutral UIs lose the intent (e.g. a delete renders as generic execute unless we detect and map it).
3. **Causal/temporal precision weakens.** stream-json's tight links (which usage delta belongs to which block; which `api_retry` preceded which message) flatten into ACP's independent notification stream. We can re-attach some via `_meta`, but cross-notification causality is not first-class in ACP.
4. **Streaming dedup risk.** Claude emits raw SSE deltas *and* a consolidated assistant message; ACP wants `agent_message_chunk` deltas. Injecting `_meta` events between chunks must not reorder or double-emit — an ordering constraint our pipeline must hold (golden tests guard it).

1. **对中立 client 的扁平化。** 在流式 `usage_update` 中，中立 client 看到的 `used` 是*一个*数字、`stopReason` 是*五选一*——它**无法**渲染 per-model 成本、*流式*缓存拆分或精确的终末原因。（turn 总量的缓存拆分*确实*通过 `session/prompt` 响应的 `usage` 到达了中立 client；损失的是流式中途 + per-model + 精确结果。）恢复出的保真度只对理解 `_meta` 的 client 存在 → **一种由构造决定的双层体验**。
2. **工具/内容的语义收窄。** Claude 的开放工具集和内容类型被折叠到 9 种 kind + 一个固定的块集合上；MCP/自定义工具退化为 `other`，异类内容退化为 text。`_meta` 保留了真相，但中立 UI 丢失了意图（例如一次删除会渲染成通用的 execute，除非我们检测并映射它）。
3. **因果/时序精度削弱。** stream-json 紧密的关联（哪个 usage 增量属于哪个块；哪个 `api_retry` 先于哪条消息）被扁平化进 ACP 各自独立的通知流。我们可以经由 `_meta` 重新挂接一些，但跨通知的因果关系在 ACP 里不是一等公民。
4. **流式去重风险。** Claude 既发出原始的 SSE 增量*又*发出一个合并后的 assistant 消息；ACP 想要的是 `agent_message_chunk` 增量。在 chunk 之间注入 `_meta` 事件时不得重排或重复发出——这是我们流水线必须保持的一个顺序约束（golden 测试守护它）。

### B. Trade-offs (deliberate choices, each with a cost) / B. 取舍（有意的选择，各有代价）
1. **Compatibility vs visibility.** Putting richness in `_meta` guarantees neutral clients never break — at the cost that the richness is **invisible unless the client cooperates**. We choose compatibility. (Tier 0 raw feed is the escape valve for clients that want everything.)
2. **Visibility vs noise (Tier 4 gating).** Surfacing every internal event as a chat line would spam neutral clients (imagine an `api_retry` message per retry). We gate Tier 4 to genuinely user-relevant events; the rest is `_meta`-only — so neutral users *don't* see hook lifecycle etc. Cost: some signal is enhanced-only.
3. **Fidelity vs version-coupling.** Deeper Claude detail = tighter coupling to drifting stream-json/SDK internals. We gate deep features behind build-version detection and **fail open** (passthrough/omit) on unknown frames. Cost: on a new build, some enrichment may silently degrade to neutral until re-verified.
4. **Wrap vs fork (affects what we can fix).** *Wrapping* the stock adapter lets us **add** `_meta` but **not fix** its native-field choices — e.g. if the stock already collapsed `used` or *suppressed* the turn-end cost notification (gated on `lastAssistantTotalUsage`), we can augment via `_meta`/raw but the *native* number stays the stock's. So wrapping **cannot deliver** the headline ungated/incremental cost. **Decision (finalized): v1 forks the mapping core** (`toAcpNotifications`/`runConsumer` + `tools.ts` — the only part we need to own), so native fixes (ungate cost, `delete`/`move` kinds) are in scope from day one. `emitRawSDKMessages` is kept only as the Tier-0 raw passthrough, not as the fidelity source.
5. **`_meta` schema stability vs iteration speed.** Enhanced clients couple to `_meta.claudeCode.*`; iterating it risks breaking them. We version it and treat changes as breaking — slowing schema churn.
6. **Out-of-band vs in-band for operator data.** Telemetry/audit go to sinks (Tier 5), keeping the editor stream clean — at the cost that the editor itself can't display them (by design).

1. **兼容性 vs 可见性。** 把丰富信息放进 `_meta` 保证了中立 client 永不破裂——代价是这些丰富信息**除非 client 配合、否则不可见**。我们选择兼容性。（Tier 0 原始流是给「想要一切」的 client 的逃生阀。）
2. **可见性 vs 噪声（Tier 4 门控）。** 把每个内部事件都当作一条聊天行呈现会给中立 client 刷屏（想象每次重试都来一条 `api_retry` 消息）。我们把 Tier 4 门控到真正与用户相关的事件；其余仅 `_meta`——所以中立用户*看不到* hook 生命周期等。代价：部分信号是增强版专属的。
3. **保真度 vs 版本耦合。** 更深的 Claude 细节 = 与漂移中的 stream-json/SDK 内部更紧的耦合。我们把深度特性门控在 build 版本探测之后，并对未知帧**fail open**（透传/省略）。代价：在一个新 build 上，某些增强可能会静默降级为中立，直到重新验证。
4. **Wrap vs fork（影响我们能修什么）。** *包装*（wrap）stock adapter 让我们能**添加** `_meta`，但**无法修正**它对原生字段的选择——例如若 stock 已经折叠了 `used`、或*抑制*了 turn 终末的成本通知（以 `lastAssistantTotalUsage` 为门控），我们可以经由 `_meta`/raw 增补，但*原生*那个数字仍是 stock 的。因此 wrap **无法交付**那个招牌式的解除门控/增量成本。**决策（已定案）：v1 fork 映射核心**（`toAcpNotifications`/`runConsumer` + `tools.ts`——我们唯一需要拥有的部分），从而原生修复（解除成本门控、`delete`/`move` kind）从第一天起就在范围内。`emitRawSDKMessages` 只保留为 Tier-0 原始透传，而非保真度来源。
5. **`_meta` schema 稳定性 vs 迭代速度。** 增强版 client 与 `_meta.claudeCode.*` 耦合；迭代它有破坏它们的风险。我们给它加版本并把改动视为破坏性的——从而放慢 schema 的变动。
6. **运维方数据的带外 vs 带内。** 遥测/审计走 sink（Tier 5），保持编辑器流的干净——代价是编辑器自身无法显示它们（这是有意为之）。

### C. Hard losses (dropped on purpose) / C. 硬损失（故意丢弃）
- Signature-only / `redacted_thinking` blocks, `keep_alive`, purely-internal frames → not represented anywhere. No information of value to an editor or operator.

- 仅签名 / `redacted_thinking` 块、`keep_alive`、纯内部帧 → 在任何地方都不表示。对编辑器或运维方没有任何有价值的信息。

## Net / 小结

The scheme is **lossless for `_meta`-aware clients on everything worth surfacing** (Tiers 1–4 + the Tier-0 raw backstop), **faithful-but-flattened for neutral clients** (Tier 1 always correct; Tiers 2–4 degrade gracefully), and **deliberately silent** on operator-only data (Tier 5) and valueless internals (Tier 6). The irreducible loss is the **two-tier experience** (neutral clients can't see what has no ACP-native home) and **semantic narrowing** of an open tool/content space onto ACP's fixed sets — both mitigated, never fully erased, by `_meta` + the opt-in raw feed.

这个方案**对理解 `_meta` 的 client 在一切值得呈现的东西上都是无损的**（Tier 1–4 + Tier-0 原始兜底），**对中立 client 忠实但扁平**（Tier 1 永远正确；Tier 2–4 优雅降级），并**有意对**仅运维方的数据（Tier 5）与无价值的内部内容（Tier 6）**保持沉默**。不可消除的损失是**双层体验**（中立 client 看不到那些没有 ACP 原生归宿的东西）与把一个开放的工具/内容空间**语义收窄**到 ACP 的固定集合上——二者都由 `_meta` + 可选的原始流缓解，但从未被完全抹除。
