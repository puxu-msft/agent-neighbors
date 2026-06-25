# PoC — Stage 3.2 native structured ContentBlocks

Goal: de-risk Stage 3.2 (emitting native ACP structured ContentBlocks for tool
results) **before** writing its design, per this project's PoC-before-spec method
(cf. [`../../poc/RESULTS.md`](../../poc/RESULTS.md)). The design that came out of
this is [`../../docs/stage-3.2-structured-content.md`](../../docs/stage-3.2-structured-content.md).

Re-runnable demonstration: `bun exp/stage-3.2-structured-content/poc.ts` (it uses
the committed reducer + the real `fetch-turn` / `read-image` captures; it does NOT
modify production code).

## Method

1. **Throwaway reducer patch (applied, then `git restore`d).** In `handleUser`
   (`src/reducer/reduce.ts`), for a WebFetch tool_result with a structured
   `tool_use_result`, replace the flattened text `content[]` block with a native
   ACP `resource`:
   ```ts
   // POC: WebFetch -> native ACP `resource` ContentBlock
   const r = toolUseResult as { url?: unknown; result?: unknown } | undefined;
   if (cached.name === "WebFetch" && typeof r?.url === "string" && typeof r?.result === "string") {
     pocContent = [{ type: "content",
       content: { type: "resource", resource: { uri: r.url, mimeType: "text/markdown", text: r.result } } }];
   }
   ```
   Then ran the `fetch-turn` golden parity test to observe what diverges.
2. **Typed validity check** — assigned candidate `resource` / `resource_link` /
   `image` blocks to `ToolCallContent` with no cast and ran `tsc --noEmit`.
3. **Capture probe** — captured a `read-image` turn (Read a 1×1 PNG) to see the
   image kind's real wire shape (is it capturable? what does the SDK deliver?).

## Findings

1. **`resource`, `resource_link`, `image` are valid ACP `ToolCallContent`** (tsc
   accepts them with no cast). Emitting them is schema-safe; a neutral client has
   a baseline branch for each (they are not extensions). So the structured-block
   surface is real, not hypothetical.
2. **web-fetch → `resource` diverges in EXACTLY ONE localized frame** — the
   completed `tool_call_update`'s `content[]` (`{type:resource}` vs stock
   `{type:text}`). All 14 other `fetch-turn` frames match stock byte-for-
   projection. `rawOutput` keeps the flattened text either way, so it stays the
   neutral floor. The divergence is isolatable → testable as a documented
   designed-divergence (assert against the structured `tool_use_result`, exclude
   that one field from stock-parity).
3. **image is a PARITY FIX, not a divergence.** The `read-image` capture shows
   `tool_use_result = {type:"image", file:{base64, type:"image/png"}}` AND the
   `tool_result.content` is a native ACP `image` block — i.e. **the stock adapter
   already emits a native `image`** (via its PATH A `toAcpContentBlock`), and our
   Stage-3.1 text-only `resultContentBlocks` simply **drops** it. So recovering it
   is ordinary stock parity (golden-testable against `read-image`), not a risky
   enhancement. The same turn also yields a `BashOutput` (the model ran `file`).

## Conclusions (carried into the design)

- Stage 3.2 is **two natures**: **parity fixes** (image — reproduce what stock
  already emits; golden-testable; fixture in hand) and **designed enhancements**
  (web-fetch → resource — beyond stock; diverges; spec oracle). Only the latter
  "leaves stock parity"; the former finishes Stage-1 parity. This reframing is the
  main thing the PoC bought — pure analysis had lumped them together as one risky
  step.
- Recommended scope: image parity first (low-risk), then web-fetch resource
  (one fixture-backed enhancement). Defer web-search / document — no capturable
  fixture here (WebSearch is API 400), and Stage 3.1 already carries their
  structured data losslessly under `_meta.claudeCode.content`.
- Open implementation decision: web-fetch **replace** the text block with the
  resource (rawOutput is the floor) vs **add alongside** (no neutral change,
  possible double-render). Leaning replace.

> **Shipped** (feat `fd6f602`, design A graduated): web-fetch **replace** as above.
> The implementation also surfaced two things this PoC had not: (1) `rawOutput` is
> the RAW `tool_result.content` passed through (the old array-join was a Stage-1
> defect), and (2) the `read-image` fixture's Bash result FORCES ```console fencing
> + makes read-image a TARGETED (not full-frame) parity test. See
> [`../../docs/stage-3.2-structured-content.md`](../../docs/stage-3.2-structured-content.md)
> "What shipped".

Captures used: [`../../test/fixtures/fetch-turn.*`](../../test/fixtures),
[`../../test/fixtures/read-image.*`](../../test/fixtures).
