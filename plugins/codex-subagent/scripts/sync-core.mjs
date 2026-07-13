// scripts/sync-core.mjs — regenerate the plugin's VENDORED copy of codex-broker's
// MCP face + core.
//
// codex-broker (claude-remote-3rd/codex-broker/src) is the SOURCE OF TRUTH. This
// plugin ships a committed copy because a marketplace install copies ONLY the
// plugin dir — so importing across the repo would break self-containment, and the
// ensure-deps bootstrap can only fetch third-party npm deps (sdk/zod), not
// first-party source. Run this after editing the source in codex-broker; drift is
// caught mechanically by test-selfcheck.mjs's drift-guard (vendored ≡ source).
//
// node: zero-dep. Exports VENDORED + bannerFor + paths so the drift-guard reuses
// the SAME banner algorithm (no drift between sync and guard).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(SCRIPTS_DIR, "..");
const REPO_ROOT = join(PLUGIN_ROOT, "..", "..");
export const SRC = join(REPO_ROOT, "claude-remote-3rd", "codex-broker", "src");

/** The 11 vendored files: 5 codex core + 6 mcp face (all sdk/zod-free). */
export const VENDORED = [
  "codex/protocol.mjs",
  "codex/events.mjs",
  "codex/session.mjs",
  "codex/transport.mjs",
  "codex/connection.mjs",
  "mcp/manager.mjs",
  "mcp/handle.mjs",
  "mcp/presentation.mjs",
  "mcp/tools.mjs",
  "mcp/_build-server.mjs",
  "mcp/_exit-on-disconnect.mjs"
];

/** A single-line provenance banner ending in ==END==\n, then the verbatim source. */
export function bannerFor(rel) {
  return `// ==VENDORED from claude-remote-3rd/codex-broker/src/${rel}; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==\n`;
}

/** Strip the banner from a vendored file's bytes -> the original source bytes. */
export function stripBanner(vendoredBuf) {
  const nl = vendoredBuf.indexOf(0x0a); // first newline ends the banner line
  return vendoredBuf.subarray(nl + 1);
}

if (import.meta.main) {
  for (const rel of VENDORED) {
    const source = readFileSync(join(SRC, rel)); // Buffer (byte-exact)
    const dest = join(PLUGIN_ROOT, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.concat([Buffer.from(bannerFor(rel), "utf8"), source]));
    console.log(`vendored ${rel}`);
  }
  console.log(`\nsynced ${VENDORED.length} files from ${SRC}`);
}
