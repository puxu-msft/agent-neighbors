# Stage 3.2 — native structured ContentBlocks (design + kick-off, PoC-grounded) / Stage 3.2 — 原生结构化 ContentBlocks（设计 + 启动提示词，以 PoC 为依据）

Status: **IMPLEMENTED** (shipped on `main`). Grounded in a PoC + two real captures
(`fetch-turn`, `read-image`) — per the project's "PoC before spec" method — and the
PoC then graduated into the implementation. The runnable PoC is preserved at
[`../exp/stage-3.2-structured-content/`](../../exp/stage-3.2-structured-content)
(`bun exp/stage-3.2-structured-content/poc.ts`). The shipped contract lives in
[`../meta-schema-reference.md` → "Native structured ContentBlocks"](../meta-schema-reference.md).

状态：**已实现**（已合入 `main`）。以一个 PoC（概念验证）加两份真实抓包（`fetch-turn`、`read-image`）为依据——遵循本项目「先 PoC 再写 spec」的方法——随后该 PoC 直接演进成了正式实现。可运行的 PoC 保留在 [`../exp/stage-3.2-structured-content/`](../../exp/stage-3.2-structured-content)（`bun exp/stage-3.2-structured-content/poc.ts`）。已交付的契约见 [`../meta-schema-reference.md` → "Native structured ContentBlocks"](../meta-schema-reference.md)。

**What shipped (and where it deviated from the original plan below):**
- **image** native ACP block — parity fix, as planned.
- **web-fetch → `resource`** — enhancement, as planned; the golden divergence is
  handled by a FIELD-level exclusion in `golden.ts` (`divergentToolCallIds` +
  `projectParity`/`expectedFramesParity`), asserting the resource separately.
- **`rawOutput` passthrough** — the original draft mislabeled the image rawOutput as
  "empty/flattened text"; it is the RAW `tool_result.content` (string or block array).
  The PoC corrected `rawOutputFromResult` to a straight passthrough (the old array-join
  was an unverified Stage-1 guess; one unit test that encoded it was fixed).
- **Bash ```console fencing** — was listed "deferred", but the `read-image` fixture's
  Bash result FORCES it for parity, so it shipped (Bash-only, `content[]`-only;
  multi-block Bash fencing stays unverified — no fixture).
- **read-image is NOT a full-frame strict-parity golden** (the plan's claim was wrong):
  its Bash *pending* tool_call hits a pre-existing Stage-1 title delta (stock
  `"Terminal"` vs the fork's `"Bash"`; the refining update recovers the command +
  rawInput identically in both). That input-side delta is orthogonal to Stage 3.2, so
  read-image asserts TARGETED result-frame parity (image block + Bash fencing) instead.

**已交付内容（以及相对下文原始计划的偏离之处）：**
- **image** 原生 ACP 块——对齐修复（parity fix），如计划所述。
- **web-fetch → `resource`**——增强，如计划所述；golden 测试中的分歧由 `golden.ts` 里一处 FIELD 级（字段级）排除处理（`divergentToolCallIds` + `projectParity`/`expectedFramesParity`），单独对该 resource 做断言。
- **`rawOutput` 透传**——原始草案把 image 的 rawOutput 误标为「空/扁平化后的文本」；实际上它是原始的 `tool_result.content`（字符串或块数组）。PoC 把 `rawOutputFromResult` 修正为直接透传（旧的数组 join 是一个未经验证的 Stage-1 猜测；有一个把它写死的单元测试被一并修正）。
- **Bash ```console 围栏（fencing）**——原列为「延后」，但 `read-image` fixture 的 Bash 结果为了与 stock 对齐而强制需要它，故已交付（仅限 Bash、仅限 `content[]`；多块 Bash 围栏仍未验证——没有 fixture）。
- **read-image 并不是一份全帧严格对齐的 golden**（计划里的这一断言是错的）：它的 Bash *pending*（待定）tool_call 命中了一个既有的 Stage-1 标题差异（stock 版为 `"Terminal"`、fork 版为 `"Bash"`；随后的 refining 更新在两侧都以完全相同的方式恢复了 command + rawInput）。该输入侧差异与 Stage 3.2 正交，所以 read-image 改为对结果帧做有针对性（TARGETED）的对齐断言（image 块 + Bash 围栏）。

The original design + kick-off are kept below as the historical record.

下文保留了原始的设计 + 启动提示词，作为历史记录。

Stage 3.1 already recovers ALL structured tool results losslessly under
`_meta.claudeCode.content`; Stage 3.2 is about which kinds also get a **native ACP
ContentBlock** so NEUTRAL clients render them structurally.

Stage 3.1 已经在 `_meta.claudeCode.content` 之下无损恢复了所有结构化的工具结果；Stage 3.2 关注的是其中哪些种类还应额外获得一个**原生 ACP ContentBlock**，以便中立（NEUTRAL）客户端能对它们做结构化渲染。

---

## Kick-off prompt — paste into a fresh, context-free session / 启动提示词——粘贴到一个全新、无上下文的会话中

This block bootstraps everything a new session needs to implement Stage 3.2
seamlessly (the convention mirrors [`../implementation-prompts.md`](../implementation-prompts.md)).
Paste it verbatim; the design detail it refers to is the rest of THIS doc.

这段文本为一个新会话无缝实现 Stage 3.2 所需的一切做好了引导（其约定沿用 [`../implementation-prompts.md`](../implementation-prompts.md)）。原样粘贴即可；它所引用的设计细节就是**本文档**的其余部分。

```text
You are implementing STAGE 3.2 (native structured ContentBlocks) of the `claude-acp`
subproject in /home/xp/src/neighbors — a SHARED, multi-session, Bun-native git repo
(other Claude sessions work here concurrently). Stages 0–3.1 + 8 are DONE and on main
(v1 is feature-complete); this is an additive follow-up. CWD CONVENTION: run all
`bun` / `git` / `tsc` commands from the `claude-remote-3rd/acp-adapter/` subdir; the paths in this prompt
are written relative to the neighbors repo ROOT — i.e. `claude-remote-3rd/acp-adapter/...` from the root,
but bare `exp/...` / `test/...` / `refs/...` resolve from INSIDE `claude-remote-3rd/acp-adapter/`. Before
doing anything, READ, in order:

  1. claude-remote-3rd/acp-adapter/docs/structured-content/as-built.md  (THIS doc: the two-natures reframe,
     the per-kind decision table, the golden-test strategy, the DECIDED choices, the
     file-by-file implementation plan + exit criteria, AND the "Unresolved items" section —
     items 1–2 there affect correctness/the test harness and are NOT yet pinned)
  2. claude-remote-3rd/acp-adapter/exp/stage-3.2-structured-content/RESULTS.md, then (from claude-remote-3rd/acp-adapter/) run
     `bun exp/stage-3.2-structured-content/poc.ts`  (re-demonstrates the findings live)
  3. claude-remote-3rd/acp-adapter/docs/meta-schema-reference.md (esp. "Structured tool content"),
     claude-remote-3rd/acp-adapter/docs/enrichment-encoding.md ("Content blocks" Tier 1/2/6),
     claude-remote-3rd/acp-adapter/docs/official-adapter-analysis.md item #11
  4. The code you will change: claude-remote-3rd/acp-adapter/src/reducer/reduce.ts (handleUser,
     resultContentBlocks, rawOutputFromResult), src/reducer/tools.ts, src/reducer/frames.ts
     (toolCallUpdate), src/helper/content.ts; the golden harness claude-remote-3rd/acp-adapter/test/golden.ts
     (project / isReducerReproduced — how divergences are filtered)
  5. The fixtures: claude-remote-3rd/acp-adapter/test/fixtures/{fetch-turn,read-image,tool-turn}.{acp.json,sdk.jsonl}
  Reference (local-only, git-ignored): refs/claude-agent-acp/src/tools.ts
  (toolUpdateFromToolResult ~469, toAcpContentBlock ~656) — the fork target for the image
  mapping. DO NOT vendor or commit anything from refs/.

LOCKED DECISIONS (inherited; do not relitigate):
  - Bun-native `bunx` package; FORK the mapping core; deterministic reducer
    (state, sdkMessage) -> frames[]; ALL extras live ONLY under `_meta.claudeCode` (a
    neutral client must work with zero _meta awareness); `rawOutput` on a tool_call_update
    is the NON-NEGOTIABLE neutral floor.
  - Stage 3.1 ALREADY ships the lossless `_meta.claudeCode.content = {tool, result}`
    passthrough (all kinds). Stage 3.2 ONLY adds NATIVE ACP ContentBlocks so neutral
    clients render the few ACP-expressible structured kinds.
  - TWO NATURES (the crux): IMAGE is a PARITY FIX — the stock already emits a native ACP
    `image` block (its PATH-A toAcpContentBlock); Stage 3.1 DROPS it. Reproducing it is
    ordinary stock parity, golden-testable, NO divergence. WEB-FETCH -> `resource` is an
    ENHANCEMENT that DIVERGES from stock (stock = one-line text); its oracle is the spec +
    the structured `tool_use_result`, and the upgraded frame is a DOCUMENTED divergence
    handled like the existing hook-diff one.
  - DECIDED: (a) web-fetch REPLACES the text content block with the `resource` (rawOutput
    keeps the flattened text, so neutral clients lose nothing). (b) image sources its
    `{data, mimeType}` from the tool_result image block's `source` — `block.source.data`
    + `block.source.media_type` (snake_case), only when `block.source.type === "base64"`;
    url/file image sources fall back to text (stock parity), NOT from tool_use_result.
    (c) match the stock for image results exactly (no stray empty text block). (d) DEFER
    web-search (WebSearch is API 400 on this account — uncapturable) and document (no
    fixture); their structure is already in `_meta.claudeCode.content`, so enhanced clients
    lose nothing — only neutral structured rendering waits for a fixture.

TASK (follow the per-kind table + golden-test strategy + file-by-file plan in THIS doc):
  1. IMAGE parity fix — `resultContentBlocks` maps a tool_result `image` block ->
     `{type:"content", content:{type:"image", data, mimeType}}` (data from
     `block.source.data`, mimeType from `block.source.media_type`; verify against
     read-image.sdk.jsonl + match refs/ tools.ts toAcpContentBlock). You will also need to
     WIDEN that function's local `TextContentBlock` return type to the ACP `ToolCallContent`
     union (it already admits image/resource). ALSO FIX `rawOutput` for array content (see
     Unresolved #1: the stock keeps the raw image-block array as rawOutput; the reducer
     currently flattens arrays to text -> would diverge). Add `read-image` to the golden
     PARITY suite (test/reducer.test.ts); it must reproduce the stock frames EXACTLY.
     Closes the Stage-3.1 image-drop gap.
  2. WEB-FETCH -> resource enhancement — on the completed tool_call_update, when the tool
     is WebFetch and the structured tool_use_result has {url, result}, emit
     `{type:"content", content:{type:"resource", resource:{uri:url, mimeType:"text/markdown", text:result}}}`
     in content[] (REPLACING the text block); keep rawOutput. Handle the golden divergence
     per the strategy: this is FIELD-level, NOT frame-level — the existing hook-diff filter
     drops a whole stock frame; here you KEEP the WebFetch completed frame but exclude only
     its `content[]` FIELD from the stock-parity comparison (a NEW field-level exclusion in
     golden.ts) and assert `content[]` separately against the structured tool_use_result.
     Keep fetch-turn's other 14 frames strict.
  3. Tests FIRST (TDD): golden image parity (read-image), the web-fetch resource assertion,
     and a neutral-compat assertion that stripping _meta from the new image/resource frames
     still yields coherent standard ACP with rawOutput intact. Update src/helper/content.ts +
     docs/meta-schema-reference.md if behavior changes. No new capability flag (structured
     content rides the existing tool _meta + native blocks).

HARD RULES:
  - TDD: write tests/fixtures FIRST, then implement; >=80% per-file coverage (`bun test`).
  - NEVER break a neutral client: strip every `_meta` -> still coherent standard ACP;
    `rawOutput` is always the floor (assert it for the new frames).
  - Build only on public surfaces; vendor nothing from refs/.
  - SHARED-REPO GIT: stage ONLY claude-remote-3rd/acp-adapter/ paths with an explicit pathspec; verify with
    `git diff --cached --name-status`; conventional commits; pass the commit message via
    `git commit -F <file>` (backticks in a `-m` double-quoted string get shell-substituted —
    a real bug that already corrupted one message).
  - COORDINATE: run the intercom `list`/`status` tools at start; announce the stage.
  - BEFORE declaring done: dispatch an independent adversarial subagent (correctness +
    neutral correctness + the golden-divergence honesty + the exit criteria); reach
    consensus; fix findings.

EXIT CRITERIA:
  - `read-image` golden PARITY green — the native `image` block is reproduced EXACTLY; the
    Stage-3.1 image-drop gap is closed.
  - `fetch-turn` completed frame emits the `resource`, asserted against the structured
    tool_use_result; the divergence is documented + isolated in golden.ts; fetch-turn's
    other frames stay strict stock parity; `rawOutput` unchanged.
  - Neutral-compat: stripping `_meta` from the new image/resource frames still yields
    coherent standard ACP; the `rawOutput` floor is intact.
  - `bun test` all green, >=80% per-file coverage; tsc/lint/format green; adversarial review SHIP.

COMMIT (pathspec-scoped): `feat(claude-acp): stage 3.2 native structured content blocks`.
Then update the living docs: meta-schema-reference.md (native blocks), README status, and this
doc's Status (-> implemented). Defer web-search/document remain documented here as the next
fixture-gated step.
```

---

## The key reframe the PoC surfaced: two different natures / PoC 揭示的关键重构视角：两种不同的性质

Stage 3.2 is NOT one thing. The PoC split it cleanly:

Stage 3.2 并不是单一的一件事。PoC 把它干净地拆成了两部分：

- **Parity fixes** — the stock adapter ALREADY emits a native structured block;
  our Stage 3.1 simplification *drops* it. Reproducing it is **stock parity**
  (golden-testable against a real capture, NO divergence). → **image**.
- **Designed enhancements** — the stock flattens to text and there is no parity to
  match; we emit a richer native block the stock never produced. This **diverges**
  from stock; the oracle is the spec + the structured `*Output`, and the existing
  golden must treat the upgraded frame as a documented divergence. → **web-fetch →
  resource** (and document/web-search if/when capturable).

- **对齐修复（Parity fixes）**——stock（原版）适配器**本来就会**发出一个原生结构化块；而我们 Stage 3.1 的简化把它*丢弃*了。重现它属于**与 stock 的对齐**（可用真实抓包做 golden 测试，无分歧）。→ **image**。
- **设计出来的增强（Designed enhancements）**——stock 会把它扁平化为文本、没有可对齐的基准；我们发出一个更丰富、stock 从未产出过的原生块。这与 stock **产生分歧**；其判据（oracle）是 spec 加上结构化的 `*Output`，且既有的 golden 必须把这个升级过的帧当作一处有文档记录的分歧来处理。→ **web-fetch → resource**（以及 document/web-search，如果/当它们可被抓包时）。

This matters: a chunk of "Stage 3.2" is actually finishing Stage-1 parity (image),
which is low-risk and fixture-backed — it should not be lumped with the riskier
divergent enhancements.

这一点很重要：「Stage 3.2」中有一块其实是在收尾 Stage-1 的对齐（image），它风险低、有 fixture 支撑——不应与风险更高的分歧型增强混为一谈。

## PoC findings (evidence) / PoC 发现（证据）

The runnable PoC prints findings 1–3; (4) is a corollary that holds throughout.

可运行的 PoC 会打印发现 1–3；（4）是一条贯穿始终成立的推论。

1. **`resource`, `resource_link`, and `image` all type-check as valid ACP
   `ToolCallContent`** (no cast) — so emitting them is schema-safe; a neutral
   client has a branch for each (they are baseline ACP, not extensions).
2. **web-fetch → `resource` diverges in exactly ONE localized frame** — the
   completed `tool_call_update`'s `content[]` (`{type:resource}` vs stock
   `{type:text}`). Everything else matches. The divergence is isolatable.
3. **image is PARITY, not divergence.** `read-image` capture: `tool_use_result =
   {type:"image", file:{base64, type:"image/png"}}` and the **tool_result.content
   is `array[image]`** — the stock's PATH A maps it to a native ACP `image` block.
   Stage 3.1's text-only `resultContentBlocks` *drops* it. So image is a
   golden-testable parity fix (reproduce the stock `image` block).
4. **(corollary) rawOutput stays the neutral floor** regardless — a client that
   can't render a `resource`/`image` still reads the result in `rawOutput` (which is
   the raw `tool_result.content`: the flattened text for text results, the raw block
   array for an image — see Unresolved #1).

1. **`resource`、`resource_link` 和 `image` 都能通过类型检查、是合法的 ACP `ToolCallContent`**（无需强制转型）——所以发出它们在 schema 层面是安全的；中立客户端对每一种都有对应的分支处理（它们是 ACP 的基线能力，而非扩展）。
2. **web-fetch → `resource` 恰好只在一个局部帧里产生分歧**——即已完成（completed）的 `tool_call_update` 的 `content[]`（`{type:resource}` 对比 stock 的 `{type:text}`）。其余一切都吻合。该分歧是可隔离的。
3. **image 是对齐（PARITY），不是分歧。** `read-image` 抓包：`tool_use_result = {type:"image", file:{base64, type:"image/png"}}`，且 **tool_result.content 是 `array[image]`**——stock 的 PATH A 会把它映射为一个原生 ACP `image` 块。而 Stage 3.1 只处理文本的 `resultContentBlocks` 把它*丢弃*了。所以 image 是一处可做 golden 测试的对齐修复（重现 stock 的 `image` 块）。
4. **（推论）无论如何 rawOutput 仍是中立底线**——一个无法渲染 `resource`/`image` 的客户端仍能从 `rawOutput` 中读到结果（它就是原始的 `tool_result.content`：文本结果对应扁平化后的文本，image 对应原始的块数组——见 Unresolved #1）。

## Per-kind decision table / 按种类的决策表

The table below stays untranslated (identifiers, cell values, and symbols are technical tokens).

下表整体不翻译（其中的标识符、单元格取值与符号均为技术 token）。

| kind | source `*Output` | tool_result.content | stock native today | Stage 3.1 (now) | Stage 3.2 target | nature | fixture |
|---|---|---|---|---|---|---|---|
| Read **image** | `FileReadOutput{type:image,base64}` | `array[image]` | ACP `image` | **dropped** | ACP `image` | **parity fix** | ✅ `read-image` |
| **web-fetch** page | `WebFetchOutput{url,result,…}` | `string` | one-line `text` | `text` + `_meta` | **+ `resource{uri,text,mimeType}`** (replace the text block; rawOutput floor stays) | **enhancement (diverges)** | ✅ `fetch-turn` |
| **Bash** | `BashOutput{stdout,stderr}` | `string` | `text` | `text` + `_meta` | `text` + `_meta` (no native home) | done | ✅ (`read-image` turn) |
| web-search | `WebSearchOutput{results[]}` | `array` | per-hit `text` | `text` + `_meta` | per-hit `resource_link` + `_meta` | enhancement | ❌ API 400 (unsupported) |
| document | document block | varies | JSON-dump `text` | `text` + `_meta` | `resource` / `resource_link` | enhancement | ❌ none |
| code-exec | `BashOutput`-like | `string` | `text` | `text` + `_meta` | `text` + `_meta` | done | partial |

## Golden-test strategy (the part pure analysis would miss) / golden 测试策略（纯分析会遗漏的部分）

- **Parity kinds (image):** add `read-image` to the golden parity suite and
  reproduce the stock `image` block EXACTLY. No special handling — it's the same
  oracle as every other golden (match stock, projection-compared). This also fixes
  the documented Stage-3.1 image-drop gap and updates `rawOutput`/content for image
  results.
- **Enhancement kinds (web-fetch resource):** the completed `tool_call_update`'s
  `content[]` intentionally differs from stock. This is a **field-level** divergence,
  unlike the existing **frame-level** hook-diff filter (which drops a whole stock
  frame the reducer never emits). In `golden.ts`, KEEP the WebFetch completed frame
  but exclude only its `content[]` FIELD from the stock-parity comparison (a NEW
  field-level exclusion), and assert that `content[]` separately against the DESIGNED
  target (the `resource` built from the structured `tool_use_result`). Keep
  `fetch-turn`'s other 14 frames under strict stock parity, and assert the stock's
  text survives in `rawOutput`.

- **对齐类（image）：** 把 `read-image` 加入 golden 对齐测试套件，并**完全精确地**重现 stock 的 `image` 块。无需特殊处理——它与其它每一份 golden 用的是同一套判据（匹配 stock、按投影比较）。这同时修复了有文档记录的 Stage-3.1 image 丢弃缺口，并更新了 image 结果的 `rawOutput`/content。
- **增强类（web-fetch resource）：** 已完成的 `tool_call_update` 的 `content[]` 有意与 stock 不同。这是一处**字段级（field-level）**分歧，不同于既有的**帧级（frame-level）**hook-diff 过滤器（后者丢弃整个 reducer 从不发出的 stock 帧）。在 `golden.ts` 中，**保留** WebFetch 的 completed 帧，但仅将其 `content[]` 这个 FIELD 从与 stock 的对齐比较中排除（一处**新增的**字段级排除），并把该 `content[]` 单独对照**设计目标**（由结构化 `tool_use_result` 构建出的 `resource`）做断言。让 `fetch-turn` 的其余 14 帧维持严格的 stock 对齐，并断言 stock 的文本在 `rawOutput` 中得以保留。

## Implementation plan (file-by-file) / 实现计划（逐文件）

1. **`src/reducer/reduce.ts`**
   - `resultContentBlocks(toolName, content)` — extend the loop: in addition to
     `text` blocks, map a tool_result `image` block →
     `{type:"content", content:{type:"image", data, mimeType}}`, taking `data` from
     `block.source.data` and `mimeType` from `block.source.media_type` (only when
     `block.source.type === "base64"`); cross-check `read-image.sdk.jsonl` + the stock
     `toAcpContentBlock` (refs/) for exact parity. WIDEN the function's local
     `TextContentBlock` return type to the ACP `ToolCallContent` union (it already admits
     the image/resource variants).
   - `handleUser` — after building `blocks`, when `cached.name === "WebFetch"` and
     the (single) `tool_use_result` has string `url` + `result`, REPLACE `blocks`
     with the `resource` ContentBlock. Keep `rawOutput = rawOutputFromResult(...)`
     and the existing `_meta.claudeCode.content` passthrough.
   - `rawOutputFromResult` — **NEEDS A FIX for array content** (see Unresolved #1):
     the stock sets `rawOutput` to the RAW `tool_result.content` (a string for text,
     the `[{type:"image",source:{…}}]` array for an image — confirmed in
     `read-image.acp.json` frame 2), but our `rawOutputFromResult` flattens arrays to
     joined `.text` (→ `""` for an image). For `read-image` golden parity, `rawOutput`
     must pass the raw content through (string and array alike). Existing string-content
     fixtures (tool-turn, fetch-turn) are unaffected.

1. **`src/reducer/reduce.ts`**
   - `resultContentBlocks(toolName, content)`——扩展这个循环：除了 `text` 块之外，把 tool_result 的 `image` 块映射为 `{type:"content", content:{type:"image", data, mimeType}}`，其中 `data` 取自 `block.source.data`、`mimeType` 取自 `block.source.media_type`（仅当 `block.source.type === "base64"` 时）；对照 `read-image.sdk.jsonl` 加 stock 的 `toAcpContentBlock`（refs/）交叉核对以求精确对齐。**加宽**该函数本地的 `TextContentBlock` 返回类型到 ACP 的 `ToolCallContent` 联合类型（它本来就接纳 image/resource 变体）。
   - `handleUser`——在构建出 `blocks` 之后，当 `cached.name === "WebFetch"` 且那（唯一的）`tool_use_result` 带有字符串 `url` + `result` 时，用 `resource` ContentBlock **替换** `blocks`。保留 `rawOutput = rawOutputFromResult(...)` 以及既有的 `_meta.claudeCode.content` 透传。
   - `rawOutputFromResult`——**针对数组内容需要一处修复**（见 Unresolved #1）：stock 把 `rawOutput` 设为原始的 `tool_result.content`（文本对应字符串，image 对应 `[{type:"image",source:{…}}]` 数组——已在 `read-image.acp.json` 第 2 帧确认），但我们的 `rawOutputFromResult` 会把数组扁平化为拼接的 `.text`（对 image 而言 → `""`）。为了 `read-image` 的 golden 对齐，`rawOutput` 必须原样透传原始内容（字符串和数组一视同仁）。既有的字符串内容 fixture（tool-turn、fetch-turn）不受影响。
2. **`test/golden.ts`** — add a FIELD-level exclusion for the web-fetch
   designed-divergence: for the WebFetch completed `tool_call_update`, omit `content[]`
   from the projection used in the stock-parity comparison (assert `content[]`
   separately in the content test). This is a NEW mechanism — the existing
   `isReducerReproduced` hook-diff filter is frame-level (drops a whole frame), which is
   not what web-fetch needs. `read-image` needs NO special handling (it's pure parity).
3. **`test/reducer.test.ts`** — add a `read-image` golden block (frame sequence +
   settle) under strict stock parity.
4. **`test/content.test.ts`** — assert: (a) the WebFetch completed frame emits the
   `resource` built from `tool_use_result.{url,result}` + keeps `rawOutput`; (b) the
   Read-image completed frame emits the native `image` block.
5. **`test/neutral-compat.test.ts`** — add `read-image`; assert stripping `_meta`
   from the image/resource frames still yields coherent standard ACP (rawOutput floor).
6. **`src/helper/content.ts` / `docs/meta-schema-reference.md`** — update only if the
   `_meta` shape changes (it should not; the native blocks are standard ACP).

2. **`test/golden.ts`**——为 web-fetch 这处设计出来的分歧新增一处 FIELD 级排除：对 WebFetch 的 completed `tool_call_update`，在用于 stock 对齐比较的投影里略去 `content[]`（在内容测试中单独对 `content[]` 做断言）。这是一个**新机制**——既有的 `isReducerReproduced` hook-diff 过滤器是帧级的（丢弃整帧），并不是 web-fetch 所需的。`read-image` **无需**特殊处理（它是纯粹的对齐）。
3. **`test/reducer.test.ts`**——在严格 stock 对齐下新增一个 `read-image` golden 块（帧序列 + settle）。
4. **`test/content.test.ts`**——断言：（a）WebFetch 的 completed 帧发出由 `tool_use_result.{url,result}` 构建的 `resource` 并保留 `rawOutput`；（b）Read-image 的 completed 帧发出原生 `image` 块。
5. **`test/neutral-compat.test.ts`**——加入 `read-image`；断言从 image/resource 帧里剥掉 `_meta` 后仍产出连贯的标准 ACP（rawOutput 底线）。
6. **`src/helper/content.ts` / `docs/meta-schema-reference.md`**——仅当 `_meta` 形状发生变化时才更新（它不应变化；这些原生块就是标准 ACP）。

## Decided (was "open decisions" — resolved from PoC evidence) / 已决定（原为「待定决策」——依据 PoC 证据敲定）

- web-fetch: **replace** the text content block with `resource` (rawOutput is the
  neutral floor, so no neutral loss; avoids the double-render of add-alongside).
- `image` `{data, mimeType}`: source from the **tool_result `image` block** (PATH-A
  parity with the stock), cross-checked against `read-image`.
- Image results **match the stock exactly** (no stray empty text block).
- web-search + document: **deferred** (no capturable fixture here); their structured
  data is already losslessly under `_meta.claudeCode.content`. `is_error` content-text
  fencing also stays deferred (named in `resultContentBlocks`' doc-comment).

- web-fetch：用 `resource` **替换**文本内容块（rawOutput 就是中立底线，所以对中立客户端无损；同时避免了「并列添加」带来的双重渲染）。
- `image` 的 `{data, mimeType}`：取自 **tool_result 的 `image` 块**（与 stock 的 PATH-A 对齐），并对照 `read-image` 交叉核对。
- image 结果**与 stock 完全一致**（不留多余的空文本块）。
- web-search + document：**延后**（此处没有可抓包的 fixture）；它们的结构化数据已经无损地存在于 `_meta.claudeCode.content` 之下。`is_error` 内容文本围栏同样保持延后（已在 `resultContentBlocks` 的文档注释中点名）。

## Unresolved items — RESOLVED by the PoC (kept for the record) / 未决事项——已由 PoC 解决（留存备查）

The first draft listed these as open. The PoC (which graduated into the shipped
implementation) resolved 1–2 and corrected the read-image assumption; 3–5 remain
defensible defaults a future fixture / real neutral client would validate. See the
"What shipped" banner at the top for the as-built summary.

初稿把这些列为待定。PoC（后来演进成了正式交付的实现）解决了 1–2 并修正了 read-image 的假设；3–5 仍是一些站得住脚的默认取舍，有待未来的 fixture / 真实中立客户端来验证。as-built（实建）摘要见顶部的「已交付内容」横幅。

1. **`rawOutput` for array (image) content — RESOLVED (was a real defect).** The stock
   passes the RAW `tool_result.content` through as `rawOutput` (string for text, the
   `[{type:"image",source:{…}}]` array for an image — `read-image.acp.json` frame 2);
   the old `rawOutputFromResult` flattened arrays to joined `.text`. Fixed to a straight
   passthrough; verified byte-identical to stock across all four fixtures. A multi-block
   *text* array is also passed raw (no fixture, but consistent with the rule).
2. **The golden field-level exclusion mechanism — RESOLVED (built + adversarially
   probed).** `golden.ts` now has `divergentToolCallIds` (identifies the WebFetch
   completed update by its emitted `resource` block), `projectParity` (drops only that
   frame's `content[]`), and `expectedFramesParity`. The fetch-turn golden gates
   `divergent.size === 1` and asserts the resource separately; probes confirmed it still
   catches regressions in every other field/frame (not vacuous).
3. **web-fetch `resource` defaults are unverified judgment calls:** `mimeType:
   "text/markdown"` (the `.result` is markdown-ish) and embedded `resource` vs the
   lighter `resource_link`. No client-side validation (we can't run Zed here).
4. **Non-base64 image sources are unverified** — url/file image sources fall back to the
   text/rawOutput floor; the only fixture is a base64 image. (Original draft also
   over-claimed read-image as full parity — corrected: it is targeted result-frame
   parity, see the top banner.)
5. **No capability flag for structured content** — deliberate: the native blocks are
   baseline ACP, so an enhanced client needn't negotiate them. Revisit only if a client
   needs to opt in.

1. **数组（image）内容的 `rawOutput`——已解决（曾是一个真实缺陷）。** stock 把原始的 `tool_result.content` 原样透传为 `rawOutput`（文本对应字符串，image 对应 `[{type:"image",source:{…}}]` 数组——`read-image.acp.json` 第 2 帧）；旧的 `rawOutputFromResult` 会把数组扁平化为拼接的 `.text`。已修复为直接透传；在全部四份 fixture 上验证与 stock 逐字节一致。多块*文本*数组也照样原样透传（无 fixture，但与该规则一致）。
2. **golden 字段级排除机制——已解决（已实现 + 经过对抗性探测）。** `golden.ts` 现在有 `divergentToolCallIds`（通过其发出的 `resource` 块来识别 WebFetch 的 completed 更新）、`projectParity`（仅丢弃该帧的 `content[]`）以及 `expectedFramesParity`。fetch-turn 的 golden 以 `divergent.size === 1` 作门控，并单独对 resource 做断言；探测确认它仍能捕获其它每一个字段/帧的回归（并非形同虚设）。
3. **web-fetch 的 `resource` 默认值是未经验证的判断取舍：** `mimeType: "text/markdown"`（因为 `.result` 偏 markdown 风格）以及内嵌 `resource` 对比更轻量的 `resource_link`。没有客户端侧的验证（我们这里跑不了 Zed）。
4. **非 base64 的 image 来源未经验证**——url/file 类型的 image 来源回退到 text/rawOutput 底线；唯一的 fixture 是一张 base64 image。（初稿还把 read-image 过度宣称为完全对齐——已更正：它是有针对性的结果帧对齐，见顶部横幅。）
5. **结构化内容没有能力协商标志（capability flag）**——这是刻意为之：这些原生块是基线 ACP，所以增强型客户端无需就它们进行协商。仅当某个客户端需要主动 opt in（选择启用）时才重新考虑。

**Latent (shipped, disclosed):** multi-block Bash output fences each text block
separately (no fixture to confirm stock wraps once) — noted in `resultContentBlocks`.

**潜在问题（已交付、已披露）：** 多块 Bash 输出会对每个文本块分别加围栏（没有 fixture 能确认 stock 只包一次）——已在 `resultContentBlocks` 中注明。
