import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn as nodeSpawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";
import { readRuntime } from "../core/runtime";
import { resolveCaller } from "../mcp/auth";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { spawnFieldsFor } from "../../rc-bridge/engine/work.mjs";
import { startIngress } from "../../ccr-ingress/src/transport.mjs";
import { createWireLog } from "../../ccr-ingress/src/wire-log.mjs";
import { capabilitySet } from "../../ccr-ingress/src/capabilities/index.mjs";
import { userTurn } from "../../ccr-ingress/src/protocol.mjs";
import { sdkUrlFor, resolveClaudeBin } from "../../ccr-ingress/src/spawn.mjs";

// ─────────────────────────────────────────────────────────────────────────────
// Spec B — BP5 + BP10 (billed live E2E). A REAL callback-capable rc-bridge peer, spawned end-to-end through
// the FULL ma-api → rc-bridge engine → ccr-ingress composition via the REAL `spawn_peer {backend:"bridge"}`
// path (NOT the hand-injected spike config), (BP5) calls `mcp__ma-peers__list_sessions` back into ma-api's
// loopback /mcp bearing its INJECTED per-worker token, and (BP10) also runs a NON-ma-peers built-in
// (`Bash echo <nonce>`) that returns cleanly — proving `bypassPermissions` makes the peer NON-SUBSET.
//
// This is the un-fakeable counterpart to exp/2026-07-08-ma-bridge-peer/spike.mjs: the spike used a
// TOKENLESS hand-written --mcp-config → `caller:"operator"`; here the identity is threaded FROM THE WORK
// ITEM that ma-api's bridge dispatch enqueued (workerToken + mcpUrl + isolated config-dir + bypass + the
// ma-peers ${VAR}-placeholder --mcp-config), so the callback resolves to `caller.kind==="worker"` with the
// peer's OWN ma sessionId — the load-bearing token→worker proof the spike could NOT do.
//
// The broker role is played inline (claim the enqueued work item, spawn a real --sdk-url worker) exactly as
// scenarios/bridge-turn-e2e.mjs does — but the spawn INVOCATION is built by the REAL orchestrator's
// `buildSpawnInvocation` (rc-bridge/broker/orchestrator.mjs) fed by the REAL `/work/poll` field-builder
// (`spawnFieldsFor`), so the composition exercises BOTH rc-bridge handoff seams (Phase 2) — no divergent
// hand-rolled arg list.
//
// ORACLES (both independent ground-truth — never the worker's words):
//   BP5 = ma-api's OWN `app.mcp.observeToolCalls` fires for the ma-peers call with `caller.kind==="worker"`
//         AND `caller.sessionId === <peer's ma id>` (NOT "operator").
//   BP10 = the `Bash` `tool_result` surfaces `is_error:false` (echoed nonce present) AND the turn COMPLETES
//         (a gated/subset peer would hang — the spike's first-run symptom).
//
// AUTO-APPROVE OFF: the ingress runs NO toolMitm capability — `--permission-mode bypassPermissions` in the
// spawn argv is what lets BOTH the built-in AND the ma-peers tool through (spawn-contract-owned, §4.4).
//
// BILLED: it drives ONE real inference turn (~$0.30, the user's own model channel). SKIPPED by default;
// runs only under CCM_LIVE=1 (the exact gate of the sibling live E2Es). A plain `bun test` PARSES the file,
// RUNS the $0 wiring dry-run below (no inference), and SKIPS the billed test — never spends.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = "claude-staging.fedstart.com";
const DATA_PORT = 8788; // ccr-ingress TLS data-plane port (approved-host cert SAN; distinct from the mesh test's port)
const CERT_DIR = new URL("../../ccr-ingress/certs/", import.meta.url).pathname;
const CERT = CERT_DIR + "cert.pem";
const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Set the orchestrator's module-load env (CA + claude bin) BEFORE the dynamic import inside a test — the
// orchestrator reads `process.env.RC_NODE_EXTRA_CA_CERTS`/`CLAUDE_BIN` at module-evaluation time, and this
// module body runs before any test body dynamically imports it. Only set when unset (respect an override).
if (!process.env.RC_NODE_EXTRA_CA_CERTS) process.env.RC_NODE_EXTRA_CA_CERTS = CERT;
if (!process.env.CLAUDE_BIN && !process.env.RC_CLAUDE) {
  try { process.env.CLAUDE_BIN = resolveClaudeBin(); } catch { /* fall back to `claude` on PATH (the orchestrator default) */ }
}

const live = process.env.CCM_LIVE === "1" ? test : test.skip;

function deferred<T = unknown>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}
async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}

function preflight() {
  let hosts = "";
  try { hosts = execSync(`getent hosts ${HOST}`).toString(); } catch { /* getent may be absent */ }
  if (!hosts.includes("127.0.0.1")) throw new Error(`/etc/hosts missing: 127.0.0.1 ${HOST} (needed so the worker's --sdk-url approved host resolves locally)`);
  if (!existsSync(CERT)) throw new Error(`missing ${CERT} (self-signed cert, SAN=${HOST})`);
}

const textOf = (ev: any) => (ev?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");

// ─────────────────────────────────────────────────────────────────────────────
// $0 WIRING DRY-RUN (always runs — proves the composition threads the work-item identity into the spawn
// inputs CORRECTLY, end-to-end MINUS the real inference). This is the honest pre-billed proof: the single
// billed run has a high chance of passing first try because the ONLY thing left unproven is that a real
// model's native MCP client honors the interpolated `${VAR}` header + the data-plane transport.
// ─────────────────────────────────────────────────────────────────────────────
test("$0 wiring dry-run: spawn_peer{backend:'bridge'} → engine.claim → spawnFieldsFor → buildSpawnInvocation threads the FULL work-item identity into the worker spawn (token resolves to the worker, ma-peers ${VAR} config, isolated dir, bypass, cwd) — no inference", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bp5-dry-data-"));
  const engineDir = mkdtempSync(join(tmpdir(), "bp5-dry-engine-"));
  const engine = createEngine(engineDir);

  let appRef: ReturnType<typeof buildServer>;
  const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
  const base = `http://127.0.0.1:${server.port}`;
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine });
  appRef = app;

  const { client } = await connect(base, "bp5-dry-driver");
  let workerId: string | undefined;
  let mcpConfigPath: string | undefined;
  try {
    // REAL operator entry point: spawn_peer with the explicit backend opt-in (NOT a raw createSession).
    const cwd = mkdtempSync(join(tmpdir(), "bp5-dry-cwd-"));
    const spawned = await callJson(client, "spawn_peer", { backend: "bridge", cwd });
    workerId = spawned.session_id as string;
    expect(typeof workerId).toBe("string");

    // ma-api-side identity (BP1/BP2): a per-worker token minted + bound to the peer; ma:runtime tuple persisted.
    const rt = readRuntime(app.store.getSession(workerId!)!);
    expect(rt.parent).toBe("operator");        // operator-rooted peer
    expect(rt.depth).toBe(0);
    expect(typeof rt.tree_id).toBe("string");  // callback-capable ⟹ a tree_id
    expect(rt.mode).toBe("isolated");          // §4.1a — isolated config-mode, not allowlist
    expect(rt.permission_mode).toBe("bypassPermissions");
    expect(typeof rt.config_dir).toBe("string"); // id-keyed isolated dir resolved (not "undefined")
    expect(existsSync(rt.config_dir as string)).toBe(true);

    // Claim the enqueued work item off the SHARED engine (what the rc-bridge broker's /work/poll claims).
    const work: any = await engine.claimWork(60_000, Date.now());
    expect(work?.sessionId).toBe(workerId);
    // The full ma-peers identity payload rode the work item (BP3) — field names agree end-to-end.
    expect(work.callbackCapable).toBe(true); // the explicit peer flag (transparent-id: replaces workerToken)
    expect(work.mcpUrl).toBe(base);
    expect(work.parent).toBe("operator");
    expect(work.depth).toBe(0);
    expect(work.permissionMode).toBe("bypassPermissions");
    expect(work.configDir).toBe(rt.config_dir);
    expect(work.mcpConfig?.mcpServers?.["ma-peers"]).toBeDefined(); // ${VAR}-placeholder ma-peers entry, no literal token

    // GROUND-TRUTH id→worker binding (transparent-id): the peer's OWN ma id (its sessionId, presented as
    // X-MA-Peer-Session) resolves against the server's authoritative ma:runtime to caller.kind==="worker"
    // with this sessionId — the same attribution the old registry gave, now from the store.
    const runtimeOf = (sid: string) => { const s = app.store.getSession(sid); if (!s) return undefined; const r = readRuntime(s); return r.tree_id === undefined ? undefined : { depth: r.depth ?? 0, tree_id: r.tree_id, status: s.status, callbackCapable: true }; };
    const resolved = resolveCaller(new Request("http://x/mcp", { method: "POST", headers: { "x-ma-peer-session": workerId! } }), runtimeOf);
    expect(resolved).toEqual({ kind: "worker", sessionId: workerId, depth: 0, treeId: rt.tree_id });

    // ── The BROKER composition, EXACTLY as production: the /work/poll field-builder feeds the orchestrator's
    // buildSpawnInvocation. No hand-rolled arg list — both rc-bridge seams (spawnFieldsFor + orchestrator).
    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
    const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: workerId! });
    const spawnFields = spawnFieldsFor({ sessionId: workerId!, sdkUrl, sessionIngressToken, epoch: 1, identity: work });
    const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
    const inv: any = buildSpawnInvocation(spawnFields);
    mcpConfigPath = inv.mcpConfigPath;

    // argv: --mcp-config <scratch> + --permission-mode bypassPermissions; NO allowlist (peer is permissive).
    expect(inv.args).toContain("--mcp-config");
    expect(inv.args).toContain(inv.mcpConfigPath);
    const pmIdx = inv.args.indexOf("--permission-mode");
    expect(pmIdx).toBeGreaterThanOrEqual(0);
    expect(inv.args[pmIdx + 1]).toBe("bypassPermissions");
    expect(inv.args).not.toContain("--allowedTools");
    expect(inv.args).not.toContain("--strict-mcp-config");
    expect(inv.args).toContain("--sdk-url");
    expect(inv.args[inv.args.indexOf("--sdk-url") + 1]).toBe(sdkUrl);

    // env: the S5 identity vars are threaded from the work item — the child interpolates ${VAR}s from these.
    const env = inv.options.env;
    expect(env.MA_MCP_SESSION).toBe(workerId); // transparent-id: the credential is the peer's own ma id
    expect(env.MA_MCP_WORKER_TOKEN).toBeUndefined(); // the secret token is retired
    expect(env.MA_MCP_URL).toBe(base);
    expect(env.CLAUDE_CODE_REMOTE_SESSION_ID).toBe(workerId);
    expect(env.MA_PARENT_SESSION_ID).toBe("operator");
    expect(env.MA_MCP_SPAWN_DEPTH).toBeUndefined(); // retired (depth is server-derived)
    expect(env.CLAUDE_CONFIG_DIR).toBe(work.configDir);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(CERT); // trusts the ccr-ingress self-signed TLS
    expect(env.CLAUDE_CODE_ENVIRONMENT_KIND).toBe("bridge");
    // Q4 (§4.4 MINOR-10): a bridge PEER OMITS the ccr-poc-test namespace default → intercom's repo-anchor holds.
    expect(env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBeUndefined();

    // cwd: C2's landing — the peer's worker runs in the requested project dir.
    expect(inv.options.cwd).toBe(work.cwd);
    expect(inv.options.cwd).toBe(cwd);

    // The --mcp-config scratch file the orchestrator WROTE equals the work item's mcpConfig CONTENT (the
    // ma-peers config with literal ${VAR} placeholders — the token is NOT in the file, it rides the env).
    const written = JSON.parse(readFileSync(inv.mcpConfigPath, "utf8"));
    expect(written).toEqual(work.mcpConfig);
    const rawFile = readFileSync(inv.mcpConfigPath, "utf8");
    expect(rawFile).toContain("${MA_MCP_URL}/mcp");
    expect(rawFile).toContain("X-MA-Peer-Session"); // transparent-id identity header (was Authorization: Bearer)
    expect(rawFile).toContain("${MA_MCP_SESSION}");
    expect(rawFile).not.toContain("Authorization"); // no Bearer secret header

    // eslint-disable-next-line no-console
    console.log(`[BP5 $0] wiring verified: token→worker resolve OK, mcp-config ${inv.mcpConfigPath} == work.mcpConfig, env identity threaded, bypass argv, cwd=${inv.options.cwd}`);

    rmSync(cwd, { recursive: true, force: true });
  } finally {
    if (mcpConfigPath) { try { rmSync(join(mcpConfigPath, ".."), { recursive: true, force: true }); } catch { /* best-effort */ } }
    if (workerId) { try { await app.fetch(new Request(`${base}/v1/sessions/${workerId}/archive`, { method: "POST" })); } catch { /* best-effort */ } }
    try { await client.close(); } catch { /* best-effort */ }
    try { await app.shutdown(); } catch { /* best-effort */ }
    server.stop(true);
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    try { rmSync(engineDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

live(
  "BP5+BP10 (billed): a REAL bridge peer spawned via spawn_peer{backend:'bridge'} calls mcp__ma-peers__list_sessions back with WORKER identity (observeToolCalls: caller.kind==='worker', sessionId==peer id) AND its own Bash built-in returns is_error:false (bypass ⟹ non-subset)",
  async () => {
    preflight();
    const findings = mkdtempSync(join(tmpdir(), "bp5-live-findings-"));
    const dataDir = mkdtempSync(join(tmpdir(), "bp5-live-data-"));
    const { appendWire } = createWireLog(findings);

    const ready = deferred();
    const result = deferred<any>();
    let assistantText = "";
    let SID: string | null = null;
    // BP5 oracle: every /mcp tool call with its RESOLVED caller (ground truth — never the worker's words).
    const toolCallsSeen: Array<{ toolName: string; kind?: string; sid?: string }> = [];
    // BP10 oracle: the built-in's tool_result (is_error + text), captured from the worker's outbound batch.
    const toolResults: Array<{ is_error: boolean; text: string }> = [];

    const engineDir = mkdtempSync(join(tmpdir(), "bp5-live-engine-"));
    const engine = createEngine(engineDir);

    let appRef: ReturnType<typeof buildServer>;
    const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
    const base = `http://127.0.0.1:${server.port}`;
    // sendToWorker frames the /v1 user turn onto the ccr-ingress data plane (composition's job, mirrors the spike).
    const app = buildServer({
      claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine,
      sendToWorker: (_sid, ev) => { if (ev.type === "user.message") ingress.push(userTurn(textOf(ev))); },
    });
    appRef = app;
    // BP5 oracle wiring: record every tool call's resolved caller.
    app.mcp.observeToolCalls((caller: any, toolName: string) => {
      toolCallsSeen.push({ toolName, kind: caller?.kind, sid: caller?.kind === "worker" ? caller.sessionId : undefined });
    });

    // ccr-ingress TLS data plane. AUTO-APPROVE OFF (no toolMitm) — bypassPermissions in the argv carries the
    // permission, proving it's spawn-contract-owned (§4.4), not a data-plane property.
    const ingress = startIngress({
      port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet([], {}), appendWire,
      onSseOpen: () => ready.resolve(),
      onWorkerEvent: (parsed: any) => {
        if (SID) app.ingestWorkerEvent(SID, parsed);
        for (const e of parsed?.events ?? []) {
          const p = e.payload ?? {};
          if (p.type === "assistant") for (const b of p.message?.content ?? []) if (b.type === "text") assistantText += b.text;
          // BP10: capture the Bash built-in's tool_result (claude stream-json: a `user` line carrying tool_result blocks).
          if (p.type === "user") for (const b of p.message?.content ?? []) {
            if (b.type === "tool_result") {
              const t = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
              toolResults.push({ is_error: b.is_error === true, text: t });
            }
          }
          if (p.type === "result") result.resolve(p);
        }
      },
    });

    const cwd = mkdtempSync(join(tmpdir(), "bp5-live-cwd-"));
    let worker: ReturnType<typeof nodeSpawn> | undefined;
    let scratchDir: string | undefined;
    let client: Client | undefined;
    try {
      // ── REAL operator path: spawn_peer{backend:"bridge"} (mints token + identity + enqueues the work item).
      const conn = await connect(base, "bp5-live-driver");
      client = conn.client;
      const spawned = await callJson(client, "spawn_peer", { backend: "bridge", cwd });
      SID = spawned.session_id as string;
      expect(typeof SID).toBe("string");
      const tree = readRuntime(app.store.getSession(SID)!).tree_id as string;

      // ── Play the broker: claim the enqueued work item; seed the ma-api-minted EMPTY isolated config-dir with
      // onboarding+trust markers so the headless --print worker neither prompts nor wedges (a HARNESS measure —
      // the identity under test is unchanged; BP5 needs NO mesh so intercom is NOT installed here). The empty
      // ma-api dir alone would risk a headless onboarding prompt; the composition seeds the minimal markers.
      const work: any = await engine.claimWork(60_000, Date.now());
      expect(work?.sessionId).toBe(SID);
      writeFileSync(join(work.configDir, ".claude.json"), JSON.stringify({
        hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, firstStartTime: new Date().toISOString(),
        projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
      }, null, 2));

      // ── Build the spawn invocation via the REAL rc-bridge seams (spawnFieldsFor → orchestrator's
      // buildSpawnInvocation), then launch the real --sdk-url worker.
      const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
      const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: SID });
      const spawnFields = spawnFieldsFor({ sessionId: SID, sdkUrl, sessionIngressToken, epoch: 1, identity: work });
      const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
      const inv: any = buildSpawnInvocation(spawnFields);
      scratchDir = inv.mcpConfigPath ? join(inv.mcpConfigPath, "..") : undefined;
      worker = nodeSpawn(inv.bin, inv.args, { ...inv.options, stdio: ["ignore", "pipe", "pipe"] });
      worker.on("error", (e) => console.error("[BP5 live] worker spawn error:", e.message));
      // eslint-disable-next-line no-console
      console.log(`[BP5 live] spawned real bridge worker for ${SID} (tree ${tree}); waiting for connect…`);

      // ── Await SSE connect → drive ONE turn (Bash echo <nonce> + ma-peers list_sessions) → await result.
      await Promise.race([ready.promise, sleep(45_000).then(() => Promise.reject(new Error("worker did not connect (sse-open) in 45s")))]);
      const nonce = Math.random().toString(36).slice(2, 10);
      const turnText =
        `First, use the Bash tool to run exactly: echo BP10-OK-${nonce}. ` +
        `Then call the MCP tool mcp__ma-peers__list_sessions (fully-qualified, no arguments). ` +
        `After BOTH return, reply with exactly: DONE`;
      await app.fetch(new Request(`${base}/v1/sessions/${SID}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: turnText }] }] }) }));
      const res: any = await Promise.race([result.promise, sleep(180_000).then(() => Promise.reject(new Error("no turn result in 180s (a gated/subset peer would hang here — BP10 fail)")))]);
      await sleep(300); // let the final batch flush through onWorkerEvent

      // eslint-disable-next-line no-console
      console.log(`[BP5 live] result subtype=${res.subtype} is_error=${res.is_error} cost=${res.total_cost_usd}`);
      // eslint-disable-next-line no-console
      console.log(`[BP5 live] tool calls seen: ${JSON.stringify(toolCallsSeen)}`);
      // eslint-disable-next-line no-console
      console.log(`[BP5 live] tool_results: ${JSON.stringify(toolResults)}  assistant=${JSON.stringify(assistantText.slice(0, 80))}`);

      // ── BP5 ORACLE: an ma-peers tool call arrived over /mcp attributed to caller.kind==="worker" with the
      // peer's OWN ma sessionId (the token→worker proof). NOT "operator" (the spike's tokenless ceiling).
      const workerMaPeersCalls = toolCallsSeen.filter((t) => t.toolName === "list_sessions" && t.kind === "worker");
      expect(workerMaPeersCalls.length).toBeGreaterThanOrEqual(1);
      expect(workerMaPeersCalls.some((t) => t.sid === SID)).toBe(true);
      // No ma-peers call should have resolved to operator (would mean the token didn't bind — the spike's gap).
      expect(toolCallsSeen.some((t) => t.toolName === "list_sessions" && t.kind !== "worker")).toBe(false);

      // ── BP10 ORACLE: the Bash built-in ran and returned cleanly (is_error:false, echoed nonce) — bypass makes
      // the peer NON-SUBSET (its own tools callable). A subset peer would have HUNG (no result → the 180s reject).
      const cleanBash = toolResults.find((r) => r.is_error === false && r.text.includes(`BP10-OK-${nonce}`));
      expect(cleanBash).toBeDefined();
      // The turn COMPLETED (result received) — corroborates BP10's non-hang.
      expect(res).toBeDefined();
    } finally {
      try { worker?.kill("SIGTERM"); } catch { /* best-effort */ }
      // Terminate the whole tree so no real claude child leaks (worker + any callback sub-peers).
      for (const s of app.store.listSessions({ limit: 1000 })) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${s.id}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await client?.close(); } catch { /* best-effort */ }
      try { ingress.stop(); } catch { /* best-effort */ }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
      for (const d of [findings, dataDir, cwd, engineDir]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
    }
  },
  360_000,
);
