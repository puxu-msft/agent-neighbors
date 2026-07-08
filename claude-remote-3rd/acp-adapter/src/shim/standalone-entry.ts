#!/usr/bin/env node
/**
 * Node-runnable standalone shim entry — the bundle source for `dist/claude-acp-shim.mjs`
 * (built via `bun build --target=node`). It mirrors the extensionless {@link
 * file://../../bin/claude-acp-shim} bun bin, but exists as a distinct `.ts` file for two
 * reasons the build recipe forces:
 *
 *  1. `bun build` treats an extensionless entry (the bun bin) as an *asset* — it copies it
 *     verbatim (keeping the `bun` shebang, ignoring `--banner`) instead of bundling. A `.ts`
 *     entry is bundled properly.
 *  2. `bun build` does NOT strip an entry's source shebang; it preserves line 1 verbatim.
 *     So this file's `#!/usr/bin/env node` becomes the product's shebang directly (no
 *     `--banner`, which would stack a second `#!` below `// @bun` → node SyntaxError). The
 *     shebang + exec bit are load-bearing: the claude-agent SDK spawns a `.mjs` at
 *     `pathToClaudeCodeExecutable` DIRECTLY (no `node|bun` prepend), so the OS needs the
 *     shebang to pick an interpreter.
 *
 * MUST NOT be imported by any other module: it has a top-level side-effecting call AND a
 * shebang, and importing a shebang'd module is a syntax error. It is a build entry only
 * (an import-guard test enforces this). The shim host (`main.ts`) holds all logic and is
 * runtime-agnostic (zero Bun deps), so this runs identically under node and bun.
 */
import { runStandalone } from "./main.ts";

runStandalone(process.argv.slice(2), process.env).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`[claude-acp-shim] FATAL: ${String(err)}\n`);
    process.exit(1);
  },
);
