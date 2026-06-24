# Binary extraction & analysis method

> Part of `exp/cc-internals/`. The **raw outputs** of this method (`bundle.js`, `bundle.pretty.js`,
> `strings-n6.txt`, `printable-runs.txt`, `raw/`) are **local-only / gitignored** under
> `refs/claude-code-2.1.175/` (proprietary-derived bulk). This report documents *how* they're
> produced so the analysis is reproducible without committing Anthropic's source.

## The binary

`claude` is distributed as a **Bun single-file executable** (`bun build --compile`): an ELF
(~250 MB, *not* stripped) that embeds the bundled JS as CommonJS modules
(`(function(exports,require,module,__filename,__dirname){…})`, `// @bun @bun-cjs` markers)
interleaved with Bun bytecode and assets (yoga, ripgrep, embedded docs). Resolve the real path:

```sh
readlink -f "$(command -v claude)"      # e.g. ~/.local/share/claude/versions/<ver>
```

The embedded JS is **plain UTF-8** — recoverable by scanning for long printable runs. It is
minified (single-char identifiers) but faithful within a run; lossy only at run boundaries (a stray
non-printable byte splits a run).

## Pipeline

1. **`extract.mjs`** — read the binary, walk bytes, collect printable runs ≥160 chars; keep those
   that look like JS (`=>`, `function`, `require(`, `const`, …) → `bundle.js` (each region tagged
   with its source byte offset); keep all runs → `printable-runs.txt`. ~689 JS regions / ~20 MB on
   a 250 MB binary.
2. **`format.mjs`** — cosmetic, string/comment/regex-aware beautifier (inserts newlines + brace
   indent) → `bundle.pretty.js`. Identifiers stay minified; output may not re-parse (regex/quote
   disambiguation is heuristic); regions with an unbalanced quote from a lossy boundary stay
   minified. For reading/structure only — `bundle.js` is the source of truth.
3. **`strings -a -n 6`** — full strings dump (`strings-n6.txt`); best for broad grep across config
   keys, env vars (`CLAUDE_*`), OTEL names (`claude_code.*`), error templates, embedded docs.

## Working the extract

```sh
R=refs/claude-code-2.1.175
grep -oE 'claude_code\.[a-z_.]+'  $R/strings-n6.txt | sort -u     # OTEL metric/event names
grep -oE 'CLAUDE_[A-Z_]+'         $R/strings-n6.txt | sort -u     # env vars / feature flags
grep -oE 'd\("tengu_[a-z_]+"'     $R/bundle.js      | sort -u     # internal analytics events
# message schemas are zod (aliased `k`): grep `k.object({type:k.literal("…")` in bundle.js
```

Key regions located this way: the activity tracker `class b4H` (busy/idle), the OSC code table
(`SEMANTIC_PROMPT:133, ITERM2_PROPRIETARY:1337, …`), and the SDK message-union zod schemas
(`bundle.js` ≈ bytes 12.41M–12.49M) — see the sibling reports.

## Caveats

- **Version drift:** identifiers and schemas change between releases; re-extract per build. The
  static extract and live experiments both ran against 2.1.175 (the static binary's file was mislabeled `2.1.92`).
- **Legal:** this is decompiled proprietary software — kept local for understanding tooling
  behavior, not for redistribution. Only analysis (these reports) and original scripts are
  committed.
