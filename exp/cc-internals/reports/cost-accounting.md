# Cost accounting — how `total_cost_usd` is computed

> Part of `exp/cc-internals/`. Where the dollar figure in a `result` event / `/cost` comes from. Short answer:
> **the upstream API returns token *usage* only; the CLI multiplies those tokens by a locally-embedded per-model
> price table to derive USD. The cost is a client-side estimate, never an upstream charge.**
>
> Line numbers reference the canonical extraction `refs/claude-code-2.1.191/app.pretty.js` (see
> [`binary-extraction-method.md`](binary-extraction-method.md) / `claude-remote-3rd/control/tools/extract-bundle.mjs`).
> Re-verify per build — identifiers and rate constants change between releases.

## The call chain

```
result.total_cost_usd  =  Σ over models of  modelUsage[model].costUSD
                          └─ each costUSD = _ne( dZ(model, usage), … )           (220005, 344109)
   dZ(model, usage)      =  k6u( L6u(model, usage), usage )                      (60171)
       L6u(model, usage) →  the per-model PRICE TABLE lookup (returns a rate object)   (60156)
       k6u(rate, usage)  →  the FORMULA: tokens × per-Mtok rates → USD               (60153)
```

The upstream HTTP response carries `usage` = **token counts only** (`input_tokens`, `output_tokens`,
`cache_creation_input_tokens`, `cache_read_input_tokens`, `server_tool_use.web_search_requests`). There is **no USD
field on the wire** — Anthropic's Messages API never returns a price. `total_cost_usd` is a separate field the CLI
fills in (e.g. it later derives `cost_usd_micros: Math.round(K * 1e6)` from the float, line 272494).

## The formula — `k6u` (line 60154)

```js
function k6u(rate, usage) {
  return usage.input_tokens            / 1e6 * rate.inputTokens
       + usage.output_tokens           / 1e6 * rate.outputTokens
       + (usage.cache_read_input_tokens ?? 0) / 1e6 * rate.promptCacheReadTokens
       + x6u(rate, usage)                                  // cache-CREATION (write) cost, 5m vs 1h split
       + (usage.server_tool_use?.web_search_requests ?? 0) * rate.webSearchRequests;
}
```

Every rate is **per-million-tokens USD** (web search is per-request). The cache-creation split `x6u` (60148):

```js
function x6u(rate, usage) {
  let n = usage.cache_creation_input_tokens ?? 0,
      r = rate.promptCacheWrite1hTokens,
      o = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, n);   // the 1h-TTL portion
  if (r === undefined || o <= 0) return n / 1e6 * rate.promptCacheWriteTokens;  // all at the 5m rate
  return o / 1e6 * r + (n - o) / 1e6 * rate.promptCacheWriteTokens;             // 1h portion at 1h rate, rest at 5m
}
```

## The price table — local, static, keyed by normalized model id

`L6u(model, usage)` (60156):

```js
function L6u(model, usage) {
  let n = ao(model);                                  // normalize the model id to a short name
  if (usage.speed === "fast") {                       // FAST mode has its own (higher) rates
    if (n === "claude-opus-4-8")                 return vhn;
    if (n === "claude-opus-4-6" || n === "claude-opus-4-7") return vzs;
  }
  let r = n0t[n];  if (r) return r;                   // n0t = the static, embedded model→rate table
  let s = Rt().additionalModelCostsCache?.[model] ?? Rt().additionalModelCostsCache?.[n];
  if (s) return s;                                    // server-pushed per-account override (see below)
  return R6u(model, n), n0t[ao(OI())] ?? I6u;         // UNKNOWN model → emit tengu_unknown_model_cost,
                                                      //   fall back to the DEFAULT model's rate, else I6u
}
```

The rate objects are **hardcoded constants** (line 60199) — USD per Mtok:

| const | input | output | cacheWrite-5m | cacheWrite-1h | cacheRead | webSearch | role |
|---|---|---|---|---|---|---|---|
| `zme` | 3 | 15 | 3.75 | 6 | 0.30 | 0.01 | Sonnet-tier |
| `Jse` | 5 | 25 | 6.25 | 10 | 0.50 | 0.01 | **= `I6u` (fallback default)**; also the effective opus-4-8 rate (see worked example) |
| `Azs` | 15 | 75 | 18.75 | 30 | 1.50 | 0.01 | classic Opus-tier |
| `vhn` | 10 | 50 | 12.5 | 20 | 1.00 | 0.01 | **opus-4-8 FAST** |
| `vzs` | 30 | 150 | 37.5 | 60 | 3.00 | 0.01 | **opus-4-6/4-7 FAST** |
| `AMr` | 0.8 | 4 | 1 | 1.6 | 0.08 | 0.01 | Haiku-tier |
| `TMr` | 1 | 5 | 1.25 | 2 | 0.10 | 0.01 | (small) |

`n0t` (the model-id → rate-object map; its assignment site wasn't pinned, but it indexes these constants by
`ao(model)`). Unknown models hit `R6u` → `W("tengu_unknown_model_cost", {model, shortName})` then the default
model's rate / `I6u` (= `Jse`). A `getOpusPricingSuffix` exists for the `[1m]` premium-context display, but the
*billed* rate for `claude-opus-4-8[1m]` resolved to `Jse` in practice (worked example below).

## Worked example (empirical, the 3rd-RC E2E turn)

The `result` event from a real `claude-opus-4-8[1m]` turn (`claude-remote-3rd/ingress/findings/wire-log.jsonl`):

```
usage = { input_tokens: 32597, output_tokens: 8, cache_creation_input_tokens: 28732 (all 5m), cache_read: 0 }
total_cost_usd = 0.34276
```

Applying `k6u` with `Jse` ($5 in / $25 out / $6.25 cacheWrite-5m):

```
32597/1e6 × 5   = 0.162985
28732/1e6 × 6.25 = 0.179575
    8/1e6 × 25   = 0.000200
                 ───────────
                   0.342760   ≈ 0.34276  ✓  (matches to the cent)
```

So the figure is exactly the local formula × the embedded `Jse` constant — confirming it is computed, not returned.

## The only override — `additionalModelCostsCache` is **server-pushed, not user config**

`Rt().additionalModelCostsCache` is **not** a settings.json knob. It is populated from the **client-data / account
response** the CLI fetches from Anthropic — the zod parser (line 206920) reads `additional_model_costs` (a
`record(model → {input_tokens, output_tokens, prompt_cache_write_tokens, prompt_cache_write_1h_tokens?,
prompt_cache_read_tokens, web_search_requests?})`) from the same payload as `oauth_account` / `model_access`, and
caches it as `additionalModelCostsCache` (206863). So this is Anthropic **pushing per-account/org custom rates**
(e.g. for new or custom models); the end user cannot set it locally.

## Implications

- **`total_cost_usd` is a client-side estimate** from the CLI's embedded list prices, keyed by the model id the
  response reports. It is *not* an authoritative bill — the upstream never sends a cost.
- **If the price table is stale** (new model / new tier not yet in `n0t`), the figure is wrong — either the fallback
  default rate (`I6u`/`Jse`) or a server-pushed `additional_model_costs` entry, if Anthropic shipped one.
- **Using a non-official model channel** (a third-party / self-hosted upstream behind `ANTHROPIC_BASE_URL`) makes the
  figure mismatch your real spend: a **known** model id is priced at Anthropic *list* rates (not your channel's
  actual cost); an **unknown** model id falls back to the default rate (`tengu_unknown_model_cost`). The only way to
  make it match is the server-pushed `additional_model_costs` — which, in a third-party setup, only a backend
  *impersonating the client-data endpoint* could inject.

## Anchors (2.1.191 `app.pretty.js`)

`k6u` 60153 · `x6u` 60148 · `L6u` 60156 · `R6u` 60168 · `dZ` 60171 · `NBe` 60175 · `qN` (format `$x/$y per Mtok`)
60183 · rate constants `zme/Jse/Azs/vzs/vhn/AMr/TMr/I6u` 60199 · `_ne` (per-model cost + advisor roll-up) 220005 ·
`additional_model_costs` zod (client-data response) 206920 · cache write to `additionalModelCostsCache` 206863 ·
telemetry `cost_usd_micros` 272494, 344116.
