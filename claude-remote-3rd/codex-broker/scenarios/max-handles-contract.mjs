/**
 * max-handles-contract — $0 contract for AC14: the concurrent-handle cap default is 1024
 * (env-unset code fallback) AND opening >8 handles no longer hits the old cap of 8.
 * The production source of truth is plugin.json.userConfig.MAX_HANDLES.default (asserted in the
 * plugin selfcheck) — .mcp.json injects it as CODEX_MAX_HANDLES which overrides this constant.
 *
 * Run: bun scenarios/max-handles-contract.mjs
 */
import { McpCodexManager, envPosInt } from "../src/mcp/manager.mjs";
import { METHOD } from "../src/codex/protocol.mjs";
import { FakeCodexClient } from "./_lib.mjs";

let failures = 0;
function check(label, cond) {
  const ok = !!cond;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failures++;
}

function fakeConnector() {
  let ts = 0;
  const connectFn = async () => new FakeCodexClient({
    responses: {
      [METHOD.THREAD_START]: () => ({ thread: { id: `thr_${++ts}` } }),
      [METHOD.TURN_INTERRUPT]: () => ({})
    }
  });
  return { connectFn };
}

async function run() {
  check("envPosInt fallback returns the default when the env var is unset", envPosInt("CODEX_MAX_HANDLES_DEFINITELY_UNSET_XYZ", 1024) === 1024);

  // A default manager (no maxHandles override, CODEX_MAX_HANDLES unset) caps at 1024, not 8.
  if (process.env.CODEX_MAX_HANDLES == null) {
    const { connectFn } = fakeConnector();
    const mgr = new McpCodexManager({ cwd: "/repo", connectFn, authCheck: () => {} });
    check("a default manager's maxHandles is 1024 (not the old 8)", mgr.maxHandles === 1024);
    for (let i = 0; i < 9; i++) await mgr.start({});
    check("opening >8 handles does NOT hit the old cap of 8", mgr.handles.size === 9);
    for (const id of [...mgr.handles.keys()]) await mgr.stop(id);
  } else {
    console.log("  (CODEX_MAX_HANDLES is set in this env — skipping the env-unset default assertion)");
  }

  if (failures) { console.log(`\nFAIL: ${failures} check(s)`); process.exit(1); }
  console.log("\nPASS");
}

run();
