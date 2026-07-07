# Phase E spec — open issues / self-review (2026-07-07)

> 文档约定：英文一段 + 中文一段交叉双语。这是对 [`steering-setmodel-spec.md`](steering-setmodel-spec.md) 的**作者自审**:我认为下一步(planning/实现)前需要修改、决策或再核验的点。按「必须解决 / 待决契约 / 待验假设 / 待钉细节」分级。引用 spec 的小节 + 代码 file:line。
>
> This is the author's self-review of the Phase E spec: the points I think need to be modified, decided, or re-verified before planning/implementation. Graded: must-resolve / contract-to-decide / assumption-to-verify / detail-to-pin. Cites the spec sections + code file:line. (An INDEPENDENT adversarial review should still run on the spec before it is finalized — this self-review does not replace it.)

## A. Must resolve before/within planning (real gaps) / 必须解决(真缺口)

### A1. The multi-turn orphan + cancel semantics are UNDEFINED — and it's the hardest part / 多轮 orphan+cancel 语义未定义,却是最难的部分

Spec §"Consumer changes" item 3 defers this to "re-verify with adversarial fake." That is too weak. The Phase-B orphan machinery (`pendingOrphanResults`, `cancelledResultSeen`, consumer.ts) was **built for exactly one in-flight turn**; its own kickoff explicitly says "an orphan arriving after the next turn's echo is provably-unreachable [in serialized mode] and is explicitly Phase E." Phase E makes it reachable, so the machinery likely needs a **partial rewrite, not a re-verify**. The undefined interleavings:
Spec §consumer 改动 item 3 把它推给「用对抗 fake 重验」,太弱。Phase-B 的 orphan 机制是为**恰好单轮在飞**造的;kickoff 明说跨轮 orphan 属 Phase E。Phase E 让它可达,故很可能要**部分重写**。未定义的交错:

- **cancel a QUEUED (not-yet-activated) turn while an earlier turn runs** — HIGH-3's per-turn logic assumed the queued turn had no in-flight SDK work; now it does (it was pushed to the live input and may already be steering).
- **steer, then cancel the steering (2nd) turn** — does turn-1 (already settled "steered"/cancelled) stay settled? Does the SDK emit one result or an orphan?
- **a stray/orphan result after a merge** — with 2 turns and 1 result, the Phase-B "one orphan per cancelled turn" accounting no longer holds.

**Resolution:** planning MUST define the multi-turn turn-state machine explicitly (turn states: queued → active → settled(end_turn|cancelled|steered); who owns a result; orphan = a result with no owner) and re-derive the orphan rules from it, then prove with adversarial fake interleavings. Treat the consumer's turn/orphan core as a **rewrite candidate**, budget for it. 规划须显式定义多轮 turn 状态机 + 从中重推 orphan 规则,按重写预算。

### A2. availableModels advertisement vs D6 lazy spawn — a real timing tension / 模型广告 与 D6 惰性 spawn 的时序矛盾

Spec §"setModel surface" says advertise the "model" option from `initializationResult().models`. But `initializationResult()` only resolves at the **first** `createQuery` — which D6 defers to the **first prompt** (no subprocess until then). ACP session config options are normally advertised at `initialize`/`newSession` — **before any prompt**. So at session-open time we do NOT know the model list. Three options, none free:
`initializationResult().models` 只在**首次** `createQuery`(D6 推到**首个 prompt**)才有;而 ACP 配置项通常在 `initialize`/`newSession`(**任何 prompt 前**)广告。故会话打开时**不知道**模型列表。三选一:

- **(a) advertise-after-first-prompt** — emit a `ConfigOptionUpdate`/session-config notification once the first query initializes. Correct but the option is absent until the first turn (client can't setModel before prompting).
- **(b) eager-spawn-to-list** — spawn claude at newSession just to read `initializationResult().models`. Breaks D6 (subprocess for a never-prompted session) + R1's sync `newSession`.
- **(c) config/static list** — advertise a configured model list; validate the value against the live models at set time.

**Resolution:** decide in planning. My lean: **(a)** (advertise-after-first-init via a config-option-update), because it preserves D6 and is honest; `setModel` before the first prompt then falls to B3. 规划定;我倾向 (a)。

### A3. DE-5 is FACTUALLY MIS-STATED — no server "reject-2nd-prompt" test exists / DE-5 事实错误——不存在 server 的「拒第二 prompt」测试

Spec DE-5 + §"Server coexistence" say to "reconcile the server within-connection reject-test with the server owner." **I verified: there is NO such server test.** The reject-a-2nd-prompt-while-busy behavior is tested at the **CONSUMER** level (`test/consumer.test.ts:528` "D3 serialize: a second concurrent submit rejects busy") — code I own from Phase C, which Phase E legitimately changes. The server registry's `markActive` (`test/server-registry.test.ts:70`) tracks busy for **EVICTION safety** (don't evict an in-flight session), NOT prompt-rejection; cross-connection safety is `registry.claim` (`:8`), untouched by steer. So the correct DE-5 is:
我核实:**不存在**这样的 server 测试。「忙时拒第二 prompt」在 **consumer** 层测(`consumer.test.ts:528`,我 Phase C 的代码,Phase E 合法地改它)。registry 的 `markActive` 是**驱逐安全**(别驱逐在飞会话)、非拒 prompt;跨连接安全是 `registry.claim`,steer 不碰。故 DE-5 应改为:

- **(1)** The within-connection reject test to change is `consumer.test.ts:528` (mine) — rewrite it to steer/queue. Not a foreign server test.
- **(2)** The REAL server interaction: a steered/**queued** turn must keep the session `markActive(true)` so the registry does not evict it mid-steer/mid-queue. `isBusy()` must count queued turns (it does today) AND the manager must reflect that into `markActive`. **This is a correctness requirement, verify it.**
- **(3)** Still coordinate on the shared hot files (`session.ts`/`consumer.ts`) with the active server session — but as file-level coordination, not "reconcile a non-existent test."

Fix DE-5 wording in the spec accordingly. 据此修 spec 的 DE-5 措辞。

## B. Contract choices to decide (underspecified, not wrong) / 待决契约

### B1. Nondeterministic settle of prompt-1 (steer vs FIFO) is client-unpredictable / prompt-1 的 settle 不确定、客户端无法预测

The SAME client action — send a 2nd `session/prompt` while busy — settles prompt-1 as **`end_turn`** (FIFO, atomic turn) OR **`cancelled`+steered** (merge, tool turn), depending on whether `claude` happened to be mid-tool-use. The client cannot predict which. This is inherent to the SDK behavior (PoC), not a bug, but the spec should **state it explicitly** as an accepted contract wart, and the client guidance (README/spec) should tell clients to handle both outcomes for an early prompt. 同一客户端动作按 claude 是否在 tool 边界产生不同 settle,固有、非 bug,但 spec 应显式声明并指导客户端两种都处理。

### B2. Usage over-attribution to the superseding turn / 用量过度归给取代者

Spec §settle-contract: the superseded turn reports **no usage**; the single merged `result`'s usage goes to the superseding turn. But that usage **includes prompt-1's partial work** (in PoC #2, the `Write(step1)` tokens). So the superseding turn's `PromptResponse.usage` **over-counts** (it bills prompt-1's tokens too). Honest at the interaction level (one result = one usage), but a client summing per-prompt usage double-counts nothing yet mis-attributes. **Decide:** accept (document "merged usage is attributed to the turn that owns the result") — my lean — or split (hard, no per-turn breakdown available). 取代者的 usage 含 prompt-1 的部分工作 → 过度计数;建议接受并文档化。

### B3. setModel timing — two undefined cases / setModel 时序两未定

Spec flags "hold pending vs reject" for setModel-before-first-prompt (no query yet). Also undefined: **setModel MID-TURN** — `query.setModel()` on a live turn: does it affect the current turn or only the next? And does it interact with a steer in flight? **Decide both:** my lean — before-first-prompt = **hold pending**, applied as `options.model` at the first `createQuery` (so a client can pick a model before prompting); mid-turn = apply to the live query (next turn), document that the current turn is unaffected. 建议:首 prompt 前=暂存待首建应用;轮中=作用于下一轮。

### B4. Explicit interrupt-and-redirect — in scope or not? / 显式 interrupt-and-redirect 是否入范围

The spec does **push-based** steer only (`claude` decides merge-vs-FIFO at its own boundary; an atomic turn won't be interrupted — the follow-up just queues). A client that wants "**stop NOW**, don't wait for a tool boundary" has no path. The earlier brainstorming raised interrupt-and-redirect (`interrupt()` + prompt) as a distinct option. **Decide:** is a forced-interrupt entry (e.g. `_meta.claudeCode.interrupt: true` on the 2nd prompt → `query.interrupt()` then push) IN Phase E, or a follow-up? Push-based alone may feel unresponsive for atomic turns. 纯 push 对原子轮不打断;是否加显式 interrupt 入口?建议决策。

## C. Assumptions to re-verify / 待验假设

### C1. "echo-vs-result ordering" as the robust distinguisher / 判别子的稳健性

The whole settle contract hinges on: a later turn's echo arriving **strictly before** the earlier turn's `result` ⟺ steer; strictly after ⟺ FIFO. The PoCs show a clean ordering, but this is load-bearing under the SDK's "single ordered FIFO stream" assumption (Phase-B correlation note). **Re-verify** there's no interleaving where `result-1` and `echo-2` race ambiguously (reason from the SDK's single-stream guarantee, or a targeted 3rd PoC). If ordering can be ambiguous, the distinguisher needs a fallback (e.g., a turn is "steered" only if a NEW echo activates while it is active-unsettled — which is already the rule; just confirm no result can be mis-ordered after the next echo). 判别子依赖 SDK 单条有序流;再核实无歧义交错。

### C2. Fake fidelity — the steer oracle risk / fake 保真度

The self-authored fake will model steer as "emit echo-2 before result-1." But real `claude`'s framing (PoC #2) is: assistant + `tool_use` + `tool_result` (turn-1 partial) → **then** the steer echo → assistant(steer) → one `result`. A too-simple fake (echo-2 immediately, no partial turn-1 frames) is **self-consistent, not an oracle** ([[self-consistent-needs-independent-oracle]]). The fake must replay the partial-turn-1-then-steer shape; the **D-E real-`claude` gate** is the backstop. State this in the test plan. fake 须复现 PoC 的部分-turn1-然后-steer 形状,否则自洽非 oracle;D-E 真门兜底。

### C3. steer × in-place-rewind recreation / steer 与 in-place rewind 重建

Undefined: a 2nd prompt (steer) arriving **during** a quiescing recreation (`recreateQuery`, consumer.ts) — or a rewind armed while a queued turn exists. The recreation quiesces the consumer + swaps the input; a concurrently-pushed steer could land on the old (ended) input or race the swap. **Define** the interaction (likely: recreation drains/rejects the queue first, or steer is disallowed during recreation). 重建期间到达的 steer 与 input 交换的竞争须定义。

## D. Details to pin (minor) / 待钉细节

- **D1.** `_meta.claudeCode.steered` exact shape in `meta-schema.ts`: `{ steered: true; bySessionMessageId?: string; byPromptUuid?: string }` (the superseding turn's id, so a client can link them). Add to the enrichment schema + a decode helper + a test.
- **D2.** `resetTurnScratch` on a **mid-turn** activation (steer): the C3 allowlist was designed for turn boundaries; a steer activates turn-2 while turn-1's assistant/tool frames may be mid-flight. Verify resetting `accumulated`/`lastAssistant`/`stopReason` mid-interaction doesn't corrupt the merged `result`'s usage or the streamed-block dedup (`streamedBlocks`/`currentStreamMessageId` are correctly NOT reset). Likely fine, but it's a C3-footgun-adjacent path — test it.

## Summary of what I'd change in the spec now / 现在就应改进 spec 的点

1. **Rewrite DE-5 + §Server-coexistence** per A3 (no server test; it's the consumer D3 test + `markActive` eviction). — factual fix, do now.
2. **Add A2 (model advertisement timing)** as an explicit open decision with the (a)/(b)/(c) options + my lean.
3. **Upgrade §Consumer-changes item 3 (A1)** from "re-verify" to "define the multi-turn turn-state machine + treat the orphan core as a rewrite candidate."
4. **Add B1/B2 as stated accepted warts**, B3/B4 as explicit open decisions.
5. **Add C1/C2/C3 to the test/risk section**, D1/D2 to a details subsection.

A1, A2, A3 are the load-bearing ones; B4 (forced interrupt) and C3 (steer×rewind) are the sleeper design questions. None invalidate the direction (push-onto-live-input + cancelled+_meta.steered + stock-parity setModel); they sharpen it.
A1/A2/A3 是承重项;B4、C3 是易忽视的设计问题。都不推翻方向,只是收紧。
