import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
// Cross-PACKAGE import (monorepo sibling, like codex-driver imports codex-broker): the SINGLE source of truth
// for the bridge work-item identity field names lives in rc-bridge. Importing it here ties the two packages
// together so a rename on EITHER side breaks this test (guards the §7 cross-component drift risk — MINOR-1).
import { IDENTITY_FIELDS } from "../../rc-bridge/engine/work.mjs";
import { resolveCaller, type CallerRuntime } from "../mcp/auth";
import { readRuntime } from "../core/runtime";

/** A /mcp Request presenting (or not) a worker identity via the X-MA-Peer-Session header — the transparent-id
 *  resolveCaller harness (replaces the retired Authorization Bearer). */
const reqWith = (peerSession?: string) =>
  new Request("http://localhost/mcp", { method: "POST", headers: peerSession ? { "x-ma-peer-session": peerSession } : {} });

/** A store-backed runtimeOf mirroring buildMcpFace's real seam (depth/tree_id from ma:runtime, status from the
 *  top-level SessionObj; a tree_id present ⟺ callback-capable). The external oracle for resolveCaller tests. */
const storeRuntimeOf = (app: { store: { getSession: (id: string) => any } }) => (sid: string): CallerRuntime | undefined => {
  const s = app.store.getSession(sid);
  if (!s) return undefined;
  const rt = readRuntime(s);
  if (rt.tree_id === undefined) return undefined;
  return { depth: rt.depth ?? 0, tree_id: rt.tree_id, status: s.status, callbackCapable: true };
};

// Phase 3 (spec B, BP1/BP2/BP7) — a CALLBACK-CAPABLE bridge peer minted through the REAL `spawn_peer
// {backend:"bridge"}` operator entry point (§4.0) mints identity through the SAME createSessionInternal
// chokepoint cloud uses (§4.1): a per-worker token, an ma:runtime tuple, and an id-keyed ISOLATED
// config-dir (§4.1a). The oracle is external — the tool result JSON + the engine's own store + the
// mcpFace accounting seams (workerTokens/quota). A fake engine captures the enqueued work item; NO real
// claude child is spawned for a bridge peer (the engine enqueues; the worker runs out-of-process).

/** A spy rc-bridge engine: captures every enqueued work item so a test can inspect the handoff payload. */
function spyEngine() {
  const items: Array<{ id: string; sessionId: string } & Record<string, unknown>> = [];
  return { enqueueWork: (w: any) => { items.push(w); return w.id; }, items };
}

async function startBackend(salt: string, opts: { engine?: ReturnType<typeof spyEngine> } = {}) {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt, engine: opts.engine as any });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}

/** Call a tool and return its single text-content block RAW (denial/error results are bracket-tagged text). */
async function callText(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return (res.content?.[0]?.text as string) ?? "";
}

/** Call a tool and parse its JSON text-content block (success results are JSON). */
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  return JSON.parse(await callText(client, name, args));
}

/** Run `fn` with MA_WORKER_CONFIG_MODE set to `mode`, restoring the prior value after. */
async function withConfigMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.MA_WORKER_CONFIG_MODE;
  process.env.MA_WORKER_CONFIG_MODE = mode;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.MA_WORKER_CONFIG_MODE;
    else process.env.MA_WORKER_CONFIG_MODE = prev;
  }
}

test("BP1/BP2: spawn_peer {backend:'bridge'} with an injected engine mints a callback-capable bridge session with identity + id-keyed isolated config-dir", async () => {
  // Run under the CLOUD default `inherit` to prove the bridge peer pins `isolated` UNCONDITIONALLY, ignoring
  // the cloud MA_WORKER_CONFIG_MODE knob (§4.1a — a default deployment's bridge spawn just works, no 400).
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-bridge-identity", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge" });
      const id = out.session_id as string;
      expect(typeof id).toBe("string");

      // The minted environment is a BRIDGE env (backend:"bridge" flowed type:"bridge" into it).
      const sess = app.store.getSession(id)!;
      expect(sess).toBeDefined();
      const env = app.store.getEnv(sess.environment_id)!;
      expect((env.config as any).type).toBe("bridge");

      // BP2 — ma:runtime carries the callback-identity tuple, isolated mode, id-keyed config-dir, bypass.
      const rt = JSON.parse(sess.metadata!["ma:runtime"] as string);
      expect(rt.claude_session_id).toBeNull(); // bridge worker self-assigns its own sid (reconciled later, §4.2a)
      expect(rt.depth).toBe(0); // operator-rooted peer
      expect(rt.parent).toBe("operator");
      expect(typeof rt.tree_id).toBe("string");
      expect(rt.mode).toBe("isolated");
      expect(rt.permission_mode).toBe("bypassPermissions");
      // config_dir is keyed on the ma `id` (NOT the undefined bridge claude-sid) and EXISTS on disk.
      expect(typeof rt.config_dir).toBe("string");
      expect(rt.config_dir).toContain(id);
      expect(existsSync(rt.config_dir)).toBe(true);

      // BP1 — the enqueued work item is CALLBACK-CAPABLE (the explicit peer flag; transparent-id: the
      // callback credential is the peer's own ma id = its sessionId, not a minted token).
      expect(engine.items[0]!.callbackCapable).toBe(true);
      expect(engine.items[0]!.sessionId).toBe(id);
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("BP3: a callback-capable bridge dispatch enqueues the FULL ma-peers identity payload (callbackCapable + mcpUrl + isolated configDir + bypass + placeholder mcp-config)", async () => {
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-bridge-payload", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge", cwd: "/tmp/ma-bridge-payload" });
      const id = out.session_id as string;

      // The fake engine captured the enqueued work item — the U2 handoff payload (BP3), field names matching
      // rc-bridge's IDENTITY_FIELDS (engine/work.mjs) end-to-end.
      expect(engine.items.length).toBe(1);
      const item = engine.items[0]!;
      expect(item.sessionId).toBe(id);
      expect(item.callbackCapable).toBe(true); // the explicit peer flag (transparent-id: replaces workerToken presence)
      expect(typeof item.mcpUrl).toBe("string");
      expect(item.mcpUrl).toContain("http"); // the ma-api loopback /mcp base url
      expect(item.parent).toBe("operator");
      expect(typeof item.treeId).toBe("string");
      expect(item.depth).toBe(0);
      expect(item.cwd).toBe("/tmp/ma-bridge-payload");
      expect(typeof item.configDir).toBe("string");
      expect(item.configDir).toContain(id); // the id-keyed isolated dir
      expect(item.permissionMode).toBe("bypassPermissions"); // NO allowlist CSV (bypass, not restrict — §4.4)
      expect((item as any).allowedTools).toBeUndefined();

      // mcpConfig = the ma-peers config CONTENT (JSON) with LITERAL placeholders — claude interpolates them
      // from the child env. Transparent-id: the identity header is the non-secret X-MA-Peer-Session: ${MA_MCP_SESSION}.
      const mcpConfig = item.mcpConfig as any;
      expect(mcpConfig.mcpServers["ma-peers"]).toBeDefined();
      const cfgStr = JSON.stringify(mcpConfig);
      expect(cfgStr).toContain("MA_MCP_URL");
      expect(cfgStr).toContain("MA_MCP_SESSION"); // the non-secret identity placeholder (was MA_MCP_WORKER_TOKEN)
      expect(cfgStr).not.toContain("Authorization"); // no Bearer secret header
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("cross-component contract: ma-api's enqueued bridge identity keys equal rc-bridge's IDENTITY_FIELDS exactly (drift guard)", async () => {
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-contract", { engine });
    const { client } = await connect(base, "spawner");
    try {
      await callJson(client, "spawn_peer", { backend: "bridge" });
      const item = engine.items[0]!;
      // The identity keys ma-api rides = the enqueued item's keys minus the bare-contract keys {id, sessionId}.
      // They must EQUAL rc-bridge's IDENTITY_FIELDS — the set /work/poll's spawnFieldsFor lifts + forwards.
      // A rename/drop on either side (ma-api's payload OR rc-bridge's array) turns this red (the two byte-pins
      // in each package would otherwise both stay green while the LIVE handoff silently broke).
      const identityKeys = Object.keys(item).filter((k) => k !== "id" && k !== "sessionId").sort();
      expect(identityKeys).toEqual([...IDENTITY_FIELDS].sort());
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("BP9: a bridge worker's system/init session_id reconciles into ma:runtime.claude_session_id (first-non-null wins, never-init keeps null)", async () => {
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-reconcile", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge" });
      const id = out.session_id as string;

      // At create, the bridge worker has not self-assigned its claude sid yet → ma:runtime holds null.
      const rt0 = JSON.parse(app.store.getSession(id)!.metadata!["ma:runtime"] as string);
      expect(rt0.claude_session_id).toBeNull();

      // Feed the worker's outbound batch carrying a system/init line (the shape ccr-ingress parses) → the
      // worker's self-assigned claude sid reconciles into ma:runtime (BP9).
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "system", subtype: "init", session_id: "claude-abc-123" } }] });
      const rt1 = JSON.parse(app.store.getSession(id)!.metadata!["ma:runtime"] as string);
      expect(rt1.claude_session_id).toBe("claude-abc-123");

      // Idempotent — a second/different init does NOT overwrite (first-non-null wins).
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "system", subtype: "init", session_id: "claude-DIFFERENT" } }] });
      const rt2 = JSON.parse(app.store.getSession(id)!.metadata!["ma:runtime"] as string);
      expect(rt2.claude_session_id).toBe("claude-abc-123");
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("a bridge session never invents a claude_session_id from a non-init / malformed worker batch (keeps null)", async () => {
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-noinit", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge" });
      const id = out.session_id as string;
      const readSid = () => JSON.parse(app.store.getSession(id)!.metadata!["ma:runtime"] as string).claude_session_id;
      // (a) a non-system line (assistant chunk) — the `type==="system"` conjunct is false.
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "assistant", message: { content: [] } } as any }] });
      expect(readSid()).toBeNull();
      // (b) a `system` line with a NON-init subtype — the `subtype==="init"` conjunct is false.
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "system", subtype: "compact_boundary", session_id: "x" } as any }] });
      expect(readSid()).toBeNull();
      // (c) a `system/init` with a NON-string session_id — the `typeof session_id==="string"` conjunct is false;
      //     it must be IGNORED (not crash, not write a bogus sid).
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "system", subtype: "init", session_id: 42 } as any }] });
      expect(readSid()).toBeNull();
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("spawn_peer {backend:'bridge'} with NO injected engine is a clean denial — no session, no quota leak", async () => {
  const { app, server, base } = await startBackend("b-bridge-noengine"); // no engine
  const { client } = await connect(base, "spawner");
  try {
    const txt = await callText(client, "spawn_peer", { backend: "bridge" });
    expect(txt).toContain("[spawn_peer denied]");
    expect(txt).toContain("bridge backend requires an injected rc-bridge engine");
    // No session minted, no quota slot leaked.
    expect(app.store.listSessions({ limit: 100 }).length).toBe(0);
    expect(app.mcp.quota.count()).toBe(0);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("ADV-5 retained: spawn_peer {config:{type:'bridge'}} WITHOUT backend still mints a CLOUD peer (implicit config.type ignored)", async () => {
  const engine = spyEngine();
  const { app, server, base } = await startBackend("b-adv5", { engine });
  const { client } = await connect(base, "spawner");
  try {
    const out = await callJson(client, "spawn_peer", { config: { type: "bridge" } });
    const sess = app.store.getSession(out.session_id)!;
    const env = app.store.getEnv(sess.environment_id)!;
    expect((env.config as any).type).toBe("cloud"); // the implicit path is still guarded; engine untouched
    expect(engine.items.length).toBe(0); // nothing enqueued to the bridge engine
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("backend:'cloud' explicit + config:{type:'bridge'} → cloud wins (explicit backend is the only opt-in)", async () => {
  const engine = spyEngine();
  const { app, server, base } = await startBackend("b-explicit-cloud", { engine });
  const { client } = await connect(base, "spawner");
  try {
    const out = await callJson(client, "spawn_peer", { backend: "cloud", config: { type: "bridge" } });
    const sess = app.store.getSession(out.session_id)!;
    expect((app.store.getEnv(sess.environment_id)!.config as any).type).toBe("cloud");
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("BP7: a /v1 bridge create (no sopts) is NON-callback — mints no worker token, no ma:runtime tuple", async () => {
  const engine = spyEngine();
  const { app, server, base } = await startBackend("b-v1-noncallback", { engine });
  try {
    const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", body: JSON.stringify({ name: "e", config: { type: "bridge" } }) }))).json() as any;
    const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json() as any;
    const sess = await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json() as any;
    // Non-callback bridge: NOT callback-capable; metadata carries no ma:runtime tuple at all (a /v1 create
    // with no metadata → sess.metadata is {} → no "ma:runtime" key). Asserted DIRECTLY (not inside a guard).
    expect(sess.metadata?.["ma:runtime"]).toBeUndefined();
    // BP7 — the enqueued work item is BARE {id, sessionId}: no identity payload rides a non-callback bridge.
    expect(engine.items.length).toBe(1);
    const item = engine.items[0]!;
    expect(item.sessionId).toBe(sess.id);
    expect(item.callbackCapable).toBeUndefined();
    expect(item.mcpConfig).toBeUndefined();
    expect(item.configDir).toBeUndefined();
    expect(item.permissionMode).toBeUndefined();
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("a callback-capable bridge peer pins isolated even under MA_WORKER_CONFIG_MODE=allowlist (the cloud knob is ignored, never coerced to allowlist)", async () => {
  await withConfigMode("allowlist", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-allowlist-ignored", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge" });
      const sess = app.store.getSession(out.session_id as string)!;
      const rt = JSON.parse(sess.metadata!["ma:runtime"] as string);
      // The bridge peer is permissive via bypassPermissions — NEVER allowlist-restricted (§4.4). The cloud
      // knob's "allowlist" value must not leak into the bridge peer's mode.
      expect(rt.mode).toBe("isolated");
      expect(existsSync(rt.config_dir)).toBe(true);
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);

test("BP8: a bridge peer's callback identity (its own ma id) resolves to worker while live, and to operator after terminal (status gate)", async () => {
  await withConfigMode("inherit", async () => {
    const engine = spyEngine();
    const { app, server, base } = await startBackend("b-bp8", { engine });
    const { client } = await connect(base, "spawner");
    try {
      const out = await callJson(client, "spawn_peer", { backend: "bridge" });
      const id = out.session_id as string;
      // Transparent-id: the bridge peer's callback credential IS its own ma id (the base sessionId on the
      // work item) — no minted token. It is what the worker presents as X-MA-Peer-Session when calling back.
      const item = engine.items[0]!;
      expect(item.callbackCapable).toBe(true);
      expect(item.sessionId).toBe(id);
      expect((item as any).workerToken).toBeUndefined(); // the secret token is retired
      const treeId = JSON.parse(app.store.getSession(id)!.metadata!["ma:runtime"] as string).tree_id as string;

      const runtimeOf = storeRuntimeOf(app);
      // While LIVE: presenting the peer's own id resolves to THIS worker's identity {sessionId, depth, treeId},
      // derived from the server's authoritative ma:runtime — NOT operator.
      expect(resolveCaller(reqWith(id), runtimeOf)).toEqual({ kind: "worker", sessionId: id, depth: 0, treeId });
      // Re-presenting it resolves worker AGAIN (idempotent, no re-mint — the id is stable).
      expect(resolveCaller(reqWith(id), runtimeOf)).toEqual({ kind: "worker", sessionId: id, depth: 0, treeId });

      // Terminal via the BRIDGE-WORKER-EVENT path (§4.6): a result{is_error} batch drives
      // session.status_terminated. The transparent-id equivalent of terminal-revoke is the STATUS GATE:
      // resolveCaller now resolves the terminated peer's id to operator (a dead sid is no longer a worker).
      app.ingestWorkerEvent(id, { events: [{ payload: { type: "result", is_error: true, result: "boom" } }] });
      expect(app.store.getSession(id)!.status).toBe("terminated");
      expect(resolveCaller(reqWith(id), runtimeOf)).toEqual({ kind: "operator" });

      // Post-restart: a fresh empty store (no session) also resolves the id to operator — a silent identity
      // downgrade (NOT a fabricated continued identity), the same honest limitation as before.
      const emptyRuntimeOf = storeRuntimeOf({ store: { getSession: () => undefined } });
      expect(resolveCaller(reqWith(id), emptyRuntimeOf)).toEqual({ kind: "operator" });
    } finally {
      await client.close();
      await app.shutdown();
      server.stop(true);
    }
  });
}, 15000);
