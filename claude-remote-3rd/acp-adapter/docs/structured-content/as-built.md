# Stage 3.2 — native structured ContentBlocks (design + kick-off, PoC-grounded)

Status: **IMPLEMENTED** (shipped on `main`). Grounded in a PoC + two real captures
(`fetch-turn`, `read-image`) — per the project's "PoC before spec" method — and the
PoC then graduated into the implementation. The runnable PoC is preserved at
[`../exp/stage-3.2-structured-content/`](../../exp/stage-3.2-structured-content)
(`bun exp/stage-3.2-structured-content/poc.ts`). The shipped contract lives in
[`../meta-schema-reference.md` → "Native structured ContentBlocks"](../meta-schema-reference.md).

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

The original design + kick-off are kept below as the historical record.

Stage 3.1 already recovers ALL structured tool results losslessly under
`_meta.claudeCode.content`; Stage 3.2 is about which kinds also get a **native ACP
ContentBlock** so NEUTRAL clients render them structurally.

---

## Kick-off prompt — paste into a fresh, context-free session

This block bootstraps everything a new session needs to implement Stage 3.2
seamlessly (the convention mirrors [`../implementation-prompts.md`](../implementation-prompts.md)).
Paste it verbatim; the design detail it refers to is the rest of THIS doc.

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

## The key reframe the PoC surfaced: two different natures

Stage 3.2 is NOT one thing. The PoC split it cleanly:

- **Parity fixes** — the stock adapter ALREADY emits a native structured block;
  our Stage 3.1 simplification *drops* it. Reproducing it is **stock parity**
  (golden-testable against a real capture, NO divergence). → **image**.
- **Designed enhancements** — the stock flattens to text and there is no parity to
  match; we emit a richer native block the stock never produced. This **diverges**
  from stock; the oracle is the spec + the structured `*Output`, and the existing
  golden must treat the upgraded frame as a documented divergence. → **web-fetch →
  resource** (and document/web-search if/when capturable).

This matters: a chunk of "Stage 3.2" is actually finishing Stage-1 parity (image),
which is low-risk and fixture-backed — it should not be lumped with the riskier
divergent enhancements.

## PoC findings (evidence)

The runnable PoC prints findings 1–3; (4) is a corollary that holds throughout.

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

## Per-kind decision table

| kind | source `*Output` | tool_result.content | stock native today | Stage 3.1 (now) | Stage 3.2 target | nature | fixture |
|---|---|---|---|---|---|---|---|
| Read **image** | `FileReadOutput{type:image,base64}` | `array[image]` | ACP `image` | **dropped** | ACP `image` | **parity fix** | ✅ `read-image` |
| **web-fetch** page | `WebFetchOutput{url,result,…}` | `string` | one-line `text` | `text` + `_meta` | **+ `resource{uri,text,mimeType}`** (replace the text block; rawOutput floor stays) | **enhancement (diverges)** | ✅ `fetch-turn` |
| **Bash** | `BashOutput{stdout,stderr}` | `string` | `text` | `text` + `_meta` | `text` + `_meta` (no native home) | done | ✅ (`read-image` turn) |
| web-search | `WebSearchOutput{results[]}` | `array` | per-hit `text` | `text` + `_meta` | per-hit `resource_link` + `_meta` | enhancement | ❌ API 400 (unsupported) |
| document | document block | varies | JSON-dump `text` | `text` + `_meta` | `resource` / `resource_link` | enhancement | ❌ none |
| code-exec | `BashOutput`-like | `string` | `text` | `text` + `_meta` | `text` + `_meta` | done | partial |

## Golden-test strategy (the part pure analysis would miss)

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

## Implementation plan (file-by-file)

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

## Decided (was "open decisions" — resolved from PoC evidence)

- web-fetch: **replace** the text content block with `resource` (rawOutput is the
  neutral floor, so no neutral loss; avoids the double-render of add-alongside).
- `image` `{data, mimeType}`: source from the **tool_result `image` block** (PATH-A
  parity with the stock), cross-checked against `read-image`.
- Image results **match the stock exactly** (no stray empty text block).
- web-search + document: **deferred** (no capturable fixture here); their structured
  data is already losslessly under `_meta.claudeCode.content`. `is_error` content-text
  fencing also stays deferred (named in `resultContentBlocks`' doc-comment).

## Unresolved items — RESOLVED by the PoC (kept for the record)

The first draft listed these as open. The PoC (which graduated into the shipped
implementation) resolved 1–2 and corrected the read-image assumption; 3–5 remain
defensible defaults a future fixture / real neutral client would validate. See the
"What shipped" banner at the top for the as-built summary.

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

**Latent (shipped, disclosed):** multi-block Bash output fences each text block
separately (no fixture to confirm stock wraps once) — noted in `resultContentBlocks`.
