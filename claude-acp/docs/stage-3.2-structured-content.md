# Stage 3.2 — native structured ContentBlocks (design, POC-grounded)

Status: **designed, not implemented.** This doc is grounded in a PoC + two real
captures (`fetch-turn`, `read-image`), not pure analysis — per the project's
"PoC before spec" method. The PoC is preserved + re-runnable at
[`../exp/stage-3.2-structured-content/`](../exp/stage-3.2-structured-content/)
(`bun exp/stage-3.2-structured-content/poc.ts`). Stage 3.1 already recovers ALL
structured tool results losslessly under `_meta.claudeCode.content`; Stage 3.2 is
about which kinds also get a **native ACP ContentBlock** so NEUTRAL clients
render them structurally.

## The key reframe the POC surfaced: two different natures

Stage 3.2 is NOT one thing. The POC split it cleanly:

- **Parity fixes** — the stock adapter ALREADY emits a native structured block;
  our Stage 3.1 simplification *drops* it. Reproducing it is **stock parity**
  (golden-testable against a real capture, NO divergence). → **image**.
- **Designed enhancements** — the stock flattens to text and there is no parity
  to match; we emit a richer native block the stock never produced. This
  **diverges** from stock; the oracle is the spec + the structured `*Output`, and
  the existing golden must treat the upgraded frame as a documented divergence. →
  **web-fetch → resource** (and document/web-search if/when capturable).

This matters: a chunk of "Stage 3.2" is actually finishing Stage-1 parity (image),
which is low-risk and fixture-backed — it should not be lumped with the riskier
divergent enhancements.

## POC findings (evidence)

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
4. **rawOutput stays the neutral floor** regardless — a client that can't render a
   `resource`/`image` still reads the flattened text in `rawOutput`.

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
  oracle as every other golden (match stock, projection-compared). This also
  fixes the documented Stage-3.1 image-drop gap and updates `rawOutput`/content
  for image results.
- **Enhancement kinds (web-fetch resource):** the completed `tool_call_update`'s
  `content[]` intentionally differs from stock. Handle like the existing
  hook-diff divergence: in `golden.ts`, for an upgraded frame, assert the
  reducer's `content[]` against the DESIGNED target (built from the structured
  `tool_use_result`), and exclude that field from the stock-parity comparison for
  those frames (or assert the stock's text survives in `rawOutput`). Keep
  `fetch-turn`'s other 14 frames under strict stock parity.

## Recommended Stage 3.2 scope

1. **Image parity fix** (do first — low-risk, fixture-backed, golden-testable):
   `resultContentBlocks` maps a tool_result `image` block → ACP
   `{type:"content", content:{type:"image", data, mimeType}}`; `read-image` joins
   the golden parity suite. Also resolves the Stage-3.1 image-drop gap.
2. **web-fetch → `resource`** (the one fixture-backed enhancement): build a
   `resource` from `WebFetchOutput{url,result}`; `fetch-turn`'s completed frame
   becomes a documented designed-divergence (resource in `content[]`, text in
   `rawOutput`).
3. **Defer** web-search / document (no capturable fixture here — WebSearch is API
   400; building on guessed shapes would be unverified) and `is_error` content
   fencing. Their structured data is ALREADY losslessly in `_meta.claudeCode.content`
   (Stage 3.1), so enhanced clients lose nothing; only neutral structured
   rendering waits for a fixture.

## Open decisions (resolve at implementation)

- web-fetch: **replace** the text block with `resource` (POC did this; rawOutput
  is the neutral floor) vs **add alongside** (keep stock's text + add resource —
  no neutral change but risks double-render for resource-capable clients).
  Leaning replace.
- `image` mimeType/data sourcing: from the tool_result `image` block vs the
  `tool_use_result.file.base64` (cross-check both in `read-image`).
- Whether image results should also drop the empty text block they currently
  flatten to (`rawOutput` for an image is empty) — match stock exactly.
