# Extraction method & lessons

How the `claude` binary is turned into readable source, why the method changed mid-session, and reusable lessons.

## The binary

`claude` is a **Bun single-file executable** (`bun build --compile`): a ~239 MB ELF (not stripped) for the 2.1.191
build. Inside, the **entire application** is embedded as **one CommonJS module** — a single contiguous UTF-8 run near
the end of the file, wrapped as:

```js
// @bun @source__ @bun-cjs
(function(exports, require, module, __filename, __dirname) { /* …17.4 MB of bundled app… */ })
```

That run (binary offset `220006360`, **17.42 MB**) is **valid JavaScript** — `node --check` parses it as-is. The rest
of the binary is Bun bytecode, the JS runtime, and embedded assets (yoga, ripgrep, docs).

## Two methods — why we switched

### Old method (inherited from `exp/cc-internals/tools/extract.mjs`)

Scan the **whole** binary for printable runs ≥160 chars that *look* like JS, concatenate them with `/* region @byte
N */` provenance markers → a 20 MB `bundle.js` of ~680 fragments. Then a heuristic beautifier (`format.mjs`) inserts
newlines.

Problems that surfaced this session:
- **Fragments + byte offsets.** The app run is mixed with ~679 unrelated JS-looking fragments (embedded docs,
  schemas). To read a function you `dd skip=<byteoffset>` a window and re-beautify it. Byte offsets are unstable and
  awkward; agents had to carve windows by hand.
- **`format.mjs` is heuristic** (string/regex/quote disambiguation by guesswork) — its output is **not guaranteed to
  re-parse**, and a lossy run boundary can leave a region stuck minified.
- A single 20 MB jumble is unfriendly to `grep -n` and to subagents.

### New method ([`tools/extract-bundle.mjs`](../tools/extract-bundle.mjs)) — **canonical**

1. Find the **single largest contiguous printable run** = the whole Bun-CJS app, in one faithful piece (`app.js`).
2. **Beautify from an AST** with `esbuild.transformSync(code, {minify:false})` — esbuild re-prints from the parse
   tree, so minified input becomes one-statement-per-line, indented, **and re-parses** (`node --check` clean).
   ~2.5 s for 17 MB → 420 k lines.
3. Dump `strings -a -n 6` for broad grep (env vars, URLs, event names, error templates).

Result: a single `app.pretty.js` with **stable line numbers** you `grep -n` and `Read` directly — no windowing.
`registerBridgeEnvironment` is just "line 327670", and stays there across reads.

> This answers the two methodology questions raised mid-session: **yes**, a full faithful export beats fragment-
> scatter, and **yes**, the right move was a parser-based script (esbuild) rather than fighting a 20 MB minified blob
> or a heuristic beautifier.

## Lessons (reusable for any Bun/Node SEA reverse-engineering)

1. **A `bun --compile` app is usually ONE contiguous CJS module.** Don't scatter-scan the whole binary; find the
   largest printable run and check it starts with `// @bun` / `(function(exports,require,module`. It is faithful and
   re-parseable in one piece.
2. **Beautify from an AST, not with regex.** esbuild (fast, tolerant, re-emits valid JS) >> heuristic newline
   insertion. Prettier also works but is far slower on 17 MB and can choke; esbuild is the pragmatic default.
   `node --check` the output to prove fidelity.
3. **Anchor on string literals, not identifiers.** The bundle is minified (single-char ids reused across scopes).
   Trust `"client_event"`, `tengu_bridge_*`, env-var names, URL paths, JSON keys, zod `.literal(...)`. Never assume a
   short identifier means the same thing in two regions.
4. **Analytics event names are a map of the codebase.** `grep -oE 'tengu_[a-z_]+'` and `claude_code\.[a-z_.]+`
   enumerate features and locate their functions (each `W("tengu_…")` emit site sits inside the relevant function).
5. **"Registered env var" ≠ "honored env var".** Many `CLAUDE_*` names parse through the env schema but have **zero
   readers** (dead/feature-flagged). Always grep the var's accessor symbol and **read the accessor body** before
   claiming it does anything — several bridge redirect knobs are `return;` stubs.
6. **Keep proprietary-derived bulk gitignored.** Commit the analysis and the regenerator script, never the extracted
   source. `refs/.gitignore` ignores everything but itself.

## Provenance

Static extraction of CLI **2.1.191** (`VERSION` string `2.1.191`, `BUILD_TIME 2026-06-24T11:24:03Z`,
`GIT_SHA 397db5e73d569118815b8037ca9ff2483a06bbfe`), Linux x64. Method is version-independent; **re-extract per
build** (identifiers/line numbers change every release).
