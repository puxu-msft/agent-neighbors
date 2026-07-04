/**
 * test-selfcheck — the plugin's $0 guard. Two tiers:
 *   1. drift-guard: each vendored file (banner stripped) byte-equals the
 *      codex-broker source (the source of truth). Catches "edited codex-broker
 *      without re-running scripts/sync-core.mjs". SKIPS when codex-broker is
 *      absent (a marketplace-installed copy has no source to diff against).
 *   2. boot smoke: the impl registers exactly the 6 codex_* tools, the zod
 *      schema mapping works, and the async reaper tears down before exit.
 *
 * CRITICAL: import `z` from ./mcp/_deps.mjs (the SAME zod instance the impl builds
 * its schemas with) — NOT bare "zod". _deps resolves zod's `require` condition
 * (index.cjs) while a bare import gets the ESM build (index.js); two ZodType class
 * identities would make z.object()'s cross-instance brand checks misbehave.
 *
 * Run: bun test-selfcheck.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VENDORED, SRC, PLUGIN_ROOT, stripBanner } from "./scripts/sync-core.mjs";
import { buildServer, paramsToZodShape } from "./mcp/codex-server.impl.mjs";
import { z } from "./mcp/_deps.mjs";
import { exitOnDisconnect } from "./mcp/_exit-on-disconnect.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

// ---- Tier 1: drift-guard (vendored ≡ codex-broker source) ------------------

console.log("Tier 1 — drift-guard (vendored copy ≡ codex-broker source)");
let srcPresent = true;
try {
  readFileSync(join(SRC, VENDORED[0]));
} catch {
  srcPresent = false;
}
if (!srcPresent) {
  console.log("  SKIPPED (codex-broker source absent — a marketplace-installed copy; nothing to diff)");
} else {
  for (const rel of VENDORED) {
    const source = readFileSync(join(SRC, rel)); // Buffer, byte-exact
    const vendored = readFileSync(join(PLUGIN_ROOT, rel)); // Buffer
    const firstLine = vendored.subarray(0, vendored.indexOf(0x0a)).toString("utf8");
    check(`${rel}: provenance banner present`, firstLine.includes("==END=="));
    check(`${rel}: vendored ≡ source (byte-exact)`, stripBanner(vendored).equals(source));
  }
}

// ---- Tier 2: boot smoke (registration + zod mapping + async reaper) --------

console.log("\nTier 2 — boot smoke (6-tool registration, zod schema, teardown-before-exit)");
const { server, toolNames } = buildServer({ teardown: async () => {} });
check("buildServer constructs a server", !!server && typeof server === "object");
check(
  "registers exactly the 6 codex_* tools",
  toolNames.slice().sort().join(",") === "codex_answer,codex_interrupt,codex_poll,codex_send,codex_start,codex_stop"
);

const sendShape = z.object(paramsToZodShape({ handle: { type: "string", required: true }, text: { type: "string", required: true } }));
check("required fields reject a missing value", sendShape.safeParse({ handle: "h" }).success === false);
check("all-required-present parses", sendShape.safeParse({ handle: "h", text: "hi" }).success === true);

const startShape = z.object(paramsToZodShape({ cwd: { type: "string" }, sandbox: { type: "object" } }));
check("optional fields parse when omitted", startShape.safeParse({}).success === true);
check("object param accepts an object", startShape.safeParse({ sandbox: { type: "workspaceWrite" } }).success === true);

const answerShape = z.object(paramsToZodShape({ decision: { type: "string", required: true, enum: ["approve", "decline"] } }));
check("enum param accepts a valid value", answerShape.safeParse({ decision: "approve" }).success === true);
check("enum param rejects an invalid value", answerShape.safeParse({ decision: "maybe" }).success === false);

const order = [];
const realExit = process.exit;
process.exit = (code) => { order.push(`exit:${code ?? 0}`); };
try {
  const manager = { teardown: async () => { await Promise.resolve(); order.push("teardown"); } };
  const transport = { onclose: null };
  exitOnDisconnect(transport, manager);
  transport.onclose();
  await new Promise((r) => setTimeout(r, 10));
  check("teardown runs before exit (app-server child reaped before quit)", order.join(",") === "teardown,exit:0");
} finally {
  process.exit = realExit;
}

console.log(failures === 0 ? "\nSELF-CONSISTENCY: PASS (plugin drift-guard + boot smoke)" : `\nFAIL: ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);
