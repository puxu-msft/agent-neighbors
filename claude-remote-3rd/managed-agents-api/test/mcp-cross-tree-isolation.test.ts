import { test, expect, afterEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import { seedWorker } from "./helpers/worker-caller";
import { readRuntime } from "../core/runtime";
import { maTools } from "../mcp/tools";

// S5 A3 — the DURABLE, registry-derived cross-tree ISOLATION sweep. Instead of N copy-pasted per-tool
// cross-tree checks, this ONE parametrized test asserts EVERY ownership-checked drive tool rejects a
// caller from a DIFFERENT scope with the uniform `not_found` (no existence leak, no side effect) — AND
// fails loudly if a NEW drive tool ships without isolation coverage. The invariant pinned: a tool that
// TARGETS a session (a required `session_id` param → routed through the single `ownershipDenied` guard,
// mcp/tools.ts) must never touch a session outside the caller's scope. The set under test is DERIVED from
// the registry (not hardcoded), so a future 7th drive tool is auto-swept the moment it's added — or the
// set-equality lint below fails until it's covered.
//
// Driven through the REAL buildServer /mcp co-mount against the $0 fake-claude echo fixture (same harness
// as s5-ownership.test.ts / mcp-archive.e2e.test.ts). Oracles are external: the engine's own store status
// (target-untouched) and the uniform `not_found` text.

// ─────────────────────────── 1. derive the drive-tool set FROM the registry ───────────────────────────

// A drive tool = one whose params declare a REQUIRED `session_id` (the proxy for "targets a session → must
// be ownership-checked"). maTools(ctx) builds plain descriptors WITHOUT touching ctx at construction time,
// so a `{}`-fake ctx is enough to introspect names + params. NEVER hardcode the list — this is the whole
// point: the sweep auto-covers any future required-`session_id` tool.
const DRIVE_TOOLS: string[] = maTools({} as any)
  .filter((t) => t.params?.session_id?.required === true)
  .map((t) => t.name)
  .sort();

// ─────────────────────────── 2. per-tool minimal-valid NON-session args ───────────────────────────

// The non-session args each drive tool needs so the call is well-formed and reaches the ownership guard
// (the guard runs BEFORE any side effect, so these values are never actually consumed cross-scope — a
// small send_and_wait timeout keeps it from ever blocking even if the guard regressed).
const MINIMAL_ARGS: Record<string, (sessionId: string) => Record<string, unknown>> = {
  send: (session_id) => ({ session_id, text: "x" }),
  send_and_wait: (session_id) => ({ session_id, text: "x", timeout_ms: 500 }),
  respond: (session_id) => ({ session_id, event_id: "e", decision: "approve" }),
  tail_events: (session_id) => ({ session_id }),
  interrupt: (session_id) => ({ session_id }),
  archive: (session_id) => ({ session_id }),
};

// ─────────────────────────── 3. the DURABLE lint (the key long-term feature) ───────────────────────────

/** The current drive tools, asserted as a FLOOR (subset), NOT a frozen exact list — see the sanity note below. */
const CORE_DRIVE_TOOLS = ["archive", "interrupt", "respond", "send", "send_and_wait", "tail_events"] as const;

/** Drive-tool names in `driveNames` that have no entry in `argKeys` (uncovered by the sweep). */
function uncoveredDriveTools(driveNames: string[], argKeys: string[]): string[] {
  return driveNames.filter((n) => !argKeys.includes(n));
}
/** Stale arg-map keys that are no longer required-`session_id` drive tools (dead coverage). */
function staleArgKeys(driveNames: string[], argKeys: string[]): string[] {
  return argKeys.filter((k) => !driveNames.includes(k));
}

test("lint: the registry-derived drive-tool set EQUALS the minimal-args map keys — a NEW drive tool cannot ship un-isolation-tested", () => {
  const argKeys = Object.keys(MINIMAL_ARGS).sort();

  // Sanity tripwire (NOT a second maintenance point): assert the introspection produced a NON-EMPTY set that
  // is a SUPERSET of the known CORE drive tools (a floor), rather than pinning an EXACT frozen list. This
  // still catches a mis-shaped/empty introspection (e.g. the `session_id.required` filter silently matching
  // nothing) — but a legit NEW drive tool needs only its MINIMAL_ARGS entry (below); it does NOT also have to
  // be added here. The set-equality lint (derived == MINIMAL_ARGS keys) remains the SINGLE place that bites on
  // an unlisted tool.
  expect(DRIVE_TOOLS.length).toBeGreaterThan(0);
  for (const core of CORE_DRIVE_TOOLS) {
    expect(DRIVE_TOOLS, `CORE drive tool "${core}" vanished from the registry introspection — the derivation is mis-shaped`).toContain(core);
  }

  // Forward: every derived drive tool has a table entry. If a NEW required-`session_id` tool is added to the
  // registry without an entry here, THIS assertion fails with the offending name — the architectural guard.
  const uncovered = uncoveredDriveTools(DRIVE_TOOLS, argKeys);
  expect(uncovered, `drive tool(s) [${uncovered.join(", ")}] are not covered by the cross-tree isolation sweep — add a MINIMAL_ARGS entry`).toEqual([]);

  // Reverse: no stale table entry that is no longer a drive tool (keeps the table honest as tools evolve).
  const stale = staleArgKeys(DRIVE_TOOLS, argKeys);
  expect(stale, `MINIMAL_ARGS has stale key(s) [${stale.join(", ")}] that are no longer required-session_id drive tools — remove them`).toEqual([]);

  // Set-equality (both directions collapsed): derived set == table keys.
  expect(DRIVE_TOOLS).toEqual(argKeys);
});

test("lint FAILURE-MODE: an unlisted new drive tool is caught by uncoveredDriveTools (the guard actually bites)", () => {
  // Simulate a future 7th drive tool `broadcast` added to the registry but forgotten in the args table:
  const withNewTool = [...DRIVE_TOOLS, "broadcast"].sort();
  const argKeys = Object.keys(MINIMAL_ARGS);
  expect(uncoveredDriveTools(withNewTool, argKeys)).toEqual(["broadcast"]);
  // And the forward set-equality would fail (proving the real lint above would go red on a real omission).
  expect(withNewTool).not.toEqual(argKeys.sort());
});

// ─────────────────────────── shared /mcp harness (mirrors s5-ownership.test.ts) ───────────────────────────

const ENV_KEYS = ["MA_MCP_MAX_DEPTH", "MA_MCP_TOKEN", "MA_BIND"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function startBackend(salt: string) {
  delete process.env.MA_MCP_TOKEN; // permissive tokenless-loopback default (a worker Bearer still resolves)
  delete process.env.MA_BIND;
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}

async function connect(base: string, name: string, peerSession?: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${base}/mcp`),
    peerSession ? { requestInit: { headers: { "x-ma-peer-session": peerSession } } } : undefined,
  );
  await client.connect(transport);
  return { client, transport };
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}
async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return res.content?.[0]?.text as string;
}
const treeIdOf = (app: any, id: string) => readRuntime(app.store.getSession(id)!).tree_id;

// ─────────────────────────── 4a. the sweep — WORKER caller, cross-TREE target ───────────────────────────

test("cross-tree sweep: a tree-T worker calling EVERY drive tool on a tree-U session → not_found, target untouched", async () => {
  const { app, server, base } = startBackend("iso-worker-cross-tree");
  const op = await connect(base, "operator"); // tokenless → operator
  try {
    // Operator spawns C → roots a FRESH tree U at depth 0. This is the cross-tree target.
    const C = (await callJson(op.client, "spawn_peer")).session_id as string;
    const U = treeIdOf(app, C) as string;
    expect(typeof U).toBe("string");
    const statusBefore = app.store.getSession(C)!.status;
    expect(statusBefore).not.toBe("terminated");

    // A worker A in a DIFFERENT tree T (a literal tree id that cannot collide with the fresh uuid U). Its
    // token carries {treeId: "tree-T-iso"}; resolveCaller classifies A as that worker identity, so
    // ownershipDenied checks treeIdOf(C) === "tree-T-iso" → false for every drive tool.
    const T = "tree-T-iso";
    expect(T).not.toBe(U);
    seedWorker(app, "worker-A", T, 1);
    const a = await connect(base, "worker-A", "worker-A");

    // POSITIVE CONTROL (mirrors 4b's owner-drives-own-session control on the per-TREE axis): give worker A a
    // REAL in-tree session and prove it CAN drive it. A spawn_peers D → D INHERITS tree T ("tree-T-iso"), so
    // A's per-tree ALLOW path is positively exercised. Without this, tree-T-iso has NO session in it, the
    // worker's ALLOW branch is never hit, and a regressed per-tree guard (worker misclassified as operator, or
    // all worker drives denied) would still yield not_found on C below → 4a would FALSE-PASS. Asserting the
    // in-tree drive SUCCEEDS proves the subsequent cross-tree not_found is a per-tree SCOPE rejection, not an
    // unrelated/blanket denial.
    const D = (await callJson(a.client, "spawn_peer")).session_id as string;
    expect(treeIdOf(app, D)).toBe(T); // worker spawn INHERITS the caller's tree
    const okIn = await callJson(a.client, "send_and_wait", { session_id: D, text: "worker-ok" });
    expect(okIn.status).toBe("idle");
    expect(okIn.text).toBe("echo:worker-ok"); // worker's own per-tree ALLOW path works

    // THE SWEEP: every registry-derived drive tool, called by the cross-tree worker on C → uniform not_found.
    for (const tool of DRIVE_TOOLS) {
      const out = await callText(a.client, tool, MINIMAL_ARGS[tool](C));
      expect(out, `cross-tree ${tool} must be rejected with not_found (no existence leak)`).toContain("not_found");
    }

    // Target-untouched: C's status is UNCHANGED after the whole sweep — a strong side-effect-free proof that
    // the guard runs BEFORE any side effect (interrupt/archive would have terminated/altered it otherwise).
    expect(app.store.getSession(C)!.status).toBe(statusBefore);
    expect(app.store.getSession(C)!.status).not.toBe("terminated");
    expect(app.mcp.ownership.has(C)).toBe(true); // ownership never dropped by a cross-tree archive attempt

    await a.client.close();
  } finally {
    await op.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ─────────────────────────── 4b. the sweep — OPERATOR caller, cross-CONNECTION target ───────────────────────────

test("cross-connection sweep: an operator calling EVERY drive tool on ANOTHER connection's session → not_found, target untouched", async () => {
  const { app, server, base } = startBackend("iso-operator-cross-conn");
  const a = await connect(base, "operator-a"); // tokenless → operator, connection A
  const b = await connect(base, "operator-b"); // tokenless → operator, connection B (the intruder)
  try {
    // Operator A spawns idA → owned per-connection by A's mcp-session-id.
    const idA = (await callJson(a.client, "spawn_peer")).session_id as string;
    const statusBefore = app.store.getSession(idA)!.status;
    expect(statusBefore).not.toBe("terminated");

    // THE SWEEP: operator B (a DIFFERENT connection, did not spawn idA) calls every drive tool on idA →
    // uniform not_found (S4 per-connection scope). Same registry-derived table, different scope axis.
    for (const tool of DRIVE_TOOLS) {
      const out = await callText(b.client, tool, MINIMAL_ARGS[tool](idA));
      expect(out, `cross-connection ${tool} must be rejected with not_found (no existence leak)`).toContain("not_found");
    }

    // Target-untouched after the whole sweep.
    expect(app.store.getSession(idA)!.status).toBe(statusBefore);
    expect(app.store.getSession(idA)!.status).not.toBe("terminated");
    expect(app.mcp.ownership.has(idA)).toBe(true);

    // Positive control: the REAL owner (connection A) is still able to drive it — proving the not_founds
    // above were a scope rejection, not a broken/gone session.
    const ok = await callJson(a.client, "send_and_wait", { session_id: idA, text: "owner-ok" });
    expect(ok.status).toBe("idle");
    expect(ok.text).toBe("echo:owner-ok");
  } finally {
    await a.client.close();
    await b.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
