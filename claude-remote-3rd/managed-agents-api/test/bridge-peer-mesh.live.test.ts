import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn as nodeSpawn, execSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";
import { readRuntime } from "../core/runtime";
import { createEngine } from "../../rc-bridge/engine/index.mjs";
import { spawnFieldsFor } from "../../rc-bridge/engine/work.mjs";
import { startIngress } from "../../ccr-ingress/src/transport.mjs";
import { createWireLog } from "../../ccr-ingress/src/wire-log.mjs";
import { capabilitySet } from "../../ccr-ingress/src/capabilities/index.mjs";
import { userTurn } from "../../ccr-ingress/src/protocol.mjs";
import { sdkUrlFor, resolveClaudeBin } from "../../ccr-ingress/src/spawn.mjs";
// The intercom domain lib is the SENDER side of the reachability oracle + the INDEPENDENT namespace oracle:
// namespaceKeyFor computes the SAME repo-anchor namespace the worker's hook will (so we know which redis keys
// to read — Q4: the bridge peer OMITS an explicit namespace); sendMessage posts to the worker BY ALIAS.
import { sendMessage } from "../../../plugins/intercom/lib/send-core.mjs";
import { namespaceKeyFor, __resetRepoKey, __closeRedis as closeIntercomRedis } from "../../../plugins/intercom/lib/storage/redis/conn.mjs";

// ─────────────────────────────────────────────────────────────────────────────
// Spec B — BP6 (billed live E2E). A REAL callback-capable rc-bridge peer, spawned end-to-end through the FULL
// ma-api → rc-bridge engine → ccr-ingress composition via the REAL `spawn_peer {backend:"bridge"}` path, joins
// a real intercom mesh: its SessionStart hook registers it in an EPHEMERAL redis under claude's OWN sid, and
// that sid CROSS-CHECKS `ma:runtime.claude_session_id` (populated by Task 3.3's reconciliation of the worker's
// system/init line via ingestWorkerEvent) — two independent systems agreeing on the peer's identity, a NEW
// capability the spike lacked (the spike discovered the sid FROM the mesh; here ma-api records it too). The
// peer is then reachable by an independent `send` landing in its durable redis inbox.
//
// Q3 (HONEST ANSWER, documented). ma-api's isolated config-dir is minted EMPTY (resolveWorkerConfigDir only
// mkdirSyncs). An empty dir does NOT enable intercom — the plugin must be installed/enabled + a reachable
// STORAGE_BACKEND pinned, plus onboarding/trust markers so headless claude neither prompts nor ignores the
// project settings. So this composition SEEDS the ma-api-minted isolated dir (work.configDir): it installs
// intercom into it and pins onboarding+trust, mirroring S5 P5's curated dir — and sets the worker cwd to a
// project whose `.claude/settings.json` pins STORAGE_BACKEND to the ephemeral redis. FINDING FOR THE
// COORDINATOR: the empty ma-api dir alone is INSUFFICIENT for mesh-join; a bridge deployment must seed
// intercom into the peer's isolated config-dir (either an ma-api change to seed a mesh-enabling config, or a
// documented deployment requirement that the orchestrator/deployment seeds it). This is NOT a product defect
// in the identity plumbing — it is the mesh-enablement contract §4.5 spells out (cwd+config+redis), now
// confirmed to REQUIRE a seed on the bridge path.
//
// Q4 (§4.4): the bridge peer's spawn env OMITS CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE (the real orchestrator's
// buildSpawnInvocation does not thread one) → intercom's repo-anchor default holds. The worker cwd is a
// non-git temp project → the repo-anchor resolves to `local`; we compute it INDEPENDENTLY via intercom's own
// namespaceKeyFor(workerCwd) so the oracle reads the right keys without injecting the namespace. Isolation
// comes from the EPHEMERAL redis instance (a throwaway server on a random port, FLUSHALL'd + killed in
// finally), never a real mesh (redis-test-namespace discipline).
//
// BILLED: ONE real turn's worth of process (the peer boots + registers; the mesh oracles never read its
// reply). SKIPPED by default; runs only under CCM_LIVE=1 AND when a redis-server binary is present. A plain
// `bun test` PARSES the file, RUNS the $0 wiring dry-run (no redis, no inference), and SKIPS the billed test.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = "claude-staging.fedstart.com";
const DATA_PORT = 8790; // distinct from the callback test's 8788 so the two live tests never collide on the port
const CERT_DIR = new URL("../../ccr-ingress/certs/", import.meta.url).pathname;
const CERT = CERT_DIR + "cert.pem";
const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
// The repo root is the intercom marketplace (this file is at <repo>/claude-remote-3rd/managed-agents-api/test).
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

// Orchestrator module-load env (CA + claude bin) — set BEFORE the dynamic import inside a test (see the sibling
// callback test for the rationale). Only set when unset (respect an override).
if (!process.env.RC_NODE_EXTRA_CA_CERTS) process.env.RC_NODE_EXTRA_CA_CERTS = CERT;
if (!process.env.CLAUDE_BIN && !process.env.RC_CLAUDE) {
  try { process.env.CLAUDE_BIN = resolveClaudeBin(); } catch { /* fall back to `claude` on PATH */ }
}

const REDIS_SERVER_CANDIDATES = ["/home/linuxbrew/.linuxbrew/bin/redis-server", "/usr/bin/redis-server", "/usr/local/bin/redis-server"];
function findRedisServer(): string | null {
  for (const p of REDIS_SERVER_CANDIDATES) if (existsSync(p)) return p;
  try { return execFileSync("bash", ["-lc", "command -v redis-server || true"], { encoding: "utf8" }).trim() || null; } catch { return null; }
}
const REDIS_SERVER = findRedisServer();

const gated = process.env.CCM_LIVE === "1" && !!REDIS_SERVER;
const live = gated ? test : test.skip;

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
  if (!hosts.includes("127.0.0.1")) throw new Error(`/etc/hosts missing: 127.0.0.1 ${HOST}`);
  if (!existsSync(CERT)) throw new Error(`missing ${CERT}`);
}
async function startEphemeralRedis(bin: string, port: number, dir: string) {
  const proc = Bun.spawn([bin, "--port", String(port), "--save", "", "--appendonly", "no", "--dir", dir], { stdout: "ignore", stderr: "ignore" });
  const url = `redis://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const c = new (Bun as any).RedisClient(url); await c.connect(); await c.send("PING", []); c.close(); return { proc, url }; }
    catch { await sleep(100); }
  }
  try { proc.kill(); } catch { /* best-effort */ }
  throw new Error(`ephemeral redis on ${port} never became ready`);
}

const textOf = (ev: any) => (ev?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");

// ─────────────────────────────────────────────────────────────────────────────
// $0 WIRING DRY-RUN (always runs — no redis, no inference). Proves the mesh-relevant threading: the callback-
// capable bridge peer gets an isolated config-dir threaded onto the work item + into the worker's
// CLAUDE_CONFIG_DIR, and NO explicit intercom namespace is injected (Q4 → repo-anchor default). It also
// proves the config-dir is the ma-api-minted EMPTY dir (the Q3 seed contract's starting point).
// ─────────────────────────────────────────────────────────────────────────────
test("$0 wiring dry-run: a callback-capable bridge peer threads its isolated config-dir into the worker spawn and OMITS the intercom namespace (Q4 repo-anchor default) — the ma-api dir is minted empty (Q3 seed contract)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "bp6-dry-data-"));
  const engineDir = mkdtempSync(join(tmpdir(), "bp6-dry-engine-"));
  const engine = createEngine(engineDir);
  let appRef: ReturnType<typeof buildServer>;
  const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
  const base = `http://127.0.0.1:${server.port}`;
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine });
  appRef = app;

  const { client } = await connect(base, "bp6-dry-driver");
  let workerId: string | undefined;
  let scratchDir: string | undefined;
  try {
    const cwd = mkdtempSync(join(tmpdir(), "bp6-dry-cwd-"));
    const spawned = await callJson(client, "spawn_peer", { backend: "bridge", cwd });
    workerId = spawned.session_id as string;

    const rt = readRuntime(app.store.getSession(workerId!)!);
    expect(rt.mode).toBe("isolated");
    const cfgDir = rt.config_dir as string;
    expect(typeof cfgDir).toBe("string");
    expect(existsSync(cfgDir)).toBe(true);
    // Q3: the ma-api dir is minted EMPTY (only mkdirSync'd) — the honest starting point the composition seeds.
    const before = existsSync(join(cfgDir, "settings.json"));
    expect(before).toBe(false);
    // claude_session_id is null at create (reconciled later from the worker's system/init — §4.2a / BP9).
    expect(rt.claude_session_id).toBeNull();

    const work: any = await engine.claimWork(60_000, Date.now());
    expect(work?.sessionId).toBe(workerId);
    expect(work.configDir).toBe(cfgDir);

    const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
    const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: workerId! });
    const spawnFields = spawnFieldsFor({ sessionId: workerId!, sdkUrl, sessionIngressToken, epoch: 1, identity: work });
    const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
    const inv: any = buildSpawnInvocation(spawnFields);
    scratchDir = inv.mcpConfigPath ? join(inv.mcpConfigPath, "..") : undefined;

    const env = inv.options.env;
    expect(env.CLAUDE_CONFIG_DIR).toBe(cfgDir);                       // isolated dir → the worker's config-dir
    expect(env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE).toBeUndefined(); // Q4: omitted → repo-anchor default
    expect(inv.options.cwd).toBe(cwd);                                // worker cwd = the (to-be-intercom) project
    // eslint-disable-next-line no-console
    console.log(`[BP6 $0] wiring verified: isolated cfgDir=${cfgDir} threaded, namespace omitted (repo-anchor), cwd=${cwd}`);
    rmSync(cwd, { recursive: true, force: true });
  } finally {
    if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
    if (workerId) { try { await app.fetch(new Request(`${base}/v1/sessions/${workerId}/archive`, { method: "POST" })); } catch { /* best-effort */ } }
    try { await client.close(); } catch { /* best-effort */ }
    try { await app.shutdown(); } catch { /* best-effort */ }
    server.stop(true);
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    try { rmSync(engineDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

live(
  "BP6 (billed): a REAL bridge peer spawned via spawn_peer{backend:'bridge'} joins the intercom mesh (redis oracle: self/beat/alias under claude's sid; sid cross-checks ma:runtime.claude_session_id) and is reachable by an independent send landing in its inbox",
  async () => {
    preflight();
    const port = 20000 + Math.floor(Math.random() * 15000);
    const redisUrl = `redis://127.0.0.1:${port}`;

    // Worker project cwd (non-git temp → intercom's repo-anchor namespace resolves to `local`). Its
    // .claude/settings.json pins intercom's STORAGE_BACKEND to the ephemeral redis (CC injects the option from
    // there for a trusted project; a bare env var is clobbered by CC's default-option injection — S5 P5).
    const workerCwd = mkdtempSync(join(tmpdir(), "bp6-mesh-cwd-"));

    // ── Point THIS process's intercom lib (the reachability SENDER + the namespace oracle) at the ephemeral
    // redis + the worker's project dir, so its repo-anchor namespace == the worker's. CRITICAL: never SET an
    // explicit intercom namespace (it would leak into the worker via spawnEnvFor's {...process.env} and
    // override the repo-anchor default we are verifying — Q4). Saved + restored in finally.
    const prevEnv: Record<string, string | undefined> = {
      CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND: process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND,
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE,
      INTERCOM_PROJECT_DIR: process.env.INTERCOM_PROJECT_DIR,
    };
    delete process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE; // ensure the repo-anchor default (unset)
    process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = redisUrl;
    process.env.INTERCOM_PROJECT_DIR = workerCwd; // the sender computes the SAME namespace as the worker
    __resetRepoKey(); // drop any cached git-derived key for a clean recompute against workerCwd

    // The repo-anchor namespace the worker's hook WILL register under (computed independently, no injection).
    const ns = namespaceKeyFor(workerCwd);
    const prefix = `intercom:{${ns}}:`;
    const selfKey = (sid: string) => `${prefix}session:self:${sid}`;
    const beatKey = (sid: string) => `${prefix}session:self:${sid}:beat`;
    const aliasesKey = `${prefix}aliases`;
    const inboxNewHKey = (sid: string) => `${prefix}msg:inbox:${sid}:new:h`;

    const findings = mkdtempSync(join(tmpdir(), "bp6-mesh-findings-"));
    const dataDir = mkdtempSync(join(tmpdir(), "bp6-mesh-data-"));
    const redisRoot = mkdtempSync(join(tmpdir(), "bp6-mesh-redis-"));
    const { appendWire } = createWireLog(findings);

    const ready = deferred();
    const result = deferred<any>();
    let SID: string | null = null;

    let redis: { proc: ReturnType<typeof Bun.spawn>; url: string } | undefined;
    let oracle: any;
    let worker: ReturnType<typeof nodeSpawn> | undefined;
    let ingress: any;
    let client: Client | undefined;
    let scratchDir: string | undefined;
    const engineDir = mkdtempSync(join(tmpdir(), "bp6-mesh-engine-"));
    const engine = createEngine(engineDir);

    let appRef: ReturnType<typeof buildServer>;
    const server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
    const base = `http://127.0.0.1:${server.port}`;
    const app = buildServer({
      claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base, engine,
      sendToWorker: (_sid, ev) => { if (ev.type === "user.message") ingress.push(userTurn(textOf(ev))); },
    });
    appRef = app;

    try {
      redis = await startEphemeralRedis(REDIS_SERVER!, port, redisRoot);
      oracle = new (Bun as any).RedisClient(redisUrl);
      await oracle.connect();

      // ── ccr-ingress TLS data plane (auto-approve OFF — the boot turn uses no tools; bypass rides the argv).
      // ingestWorkerEvent surfaces the worker's system/init → §4.2a reconciles ma:runtime.claude_session_id.
      ingress = startIngress({
        port: DATA_PORT, useTls: true, certDir: CERT_DIR, capabilities: capabilitySet([], {}), appendWire,
        onSseOpen: () => ready.resolve(),
        onWorkerEvent: (parsed: any) => {
          if (SID) app.ingestWorkerEvent(SID, parsed);
          for (const e of parsed?.events ?? []) { const p = e.payload ?? {}; if (p.type === "result") result.resolve(p); }
        },
      });

      // ── REAL operator path: spawn_peer{backend:"bridge"} (mints token + identity + enqueues the work item).
      const conn = await connect(base, "bp6-mesh-driver");
      client = conn.client;
      const spawned = await callJson(client, "spawn_peer", { backend: "bridge", cwd: workerCwd });
      SID = spawned.session_id as string;
      expect(typeof SID).toBe("string");

      // ── Play the broker: claim the work item, then SEED the ma-api-minted EMPTY isolated config-dir with the
      // intercom-enabling config (Q3). Mirrors S5 P5's curated dir, but targets work.configDir (the id-keyed
      // isolated dir ma-api minted) instead of a separate dir.
      const work: any = await engine.claimWork(60_000, Date.now());
      expect(work?.sessionId).toBe(SID);
      const cfgDir = work.configDir as string;
      // onboarding markers + trust for BOTH the marketplace source (repo) and the worker cwd (project settings
      // only apply to a TRUSTED workspace).
      writeFileSync(join(cfgDir, ".claude.json"), JSON.stringify({
        hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, firstStartTime: new Date().toISOString(),
        projects: {
          [REPO_ROOT]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
          [workerCwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
        },
      }, null, 2));
      writeFileSync(join(cfgDir, "settings.json"), JSON.stringify({
        enabledPlugins: { "intercom@xps-marketplace": true },
        extraKnownMarketplaces: { "xps-marketplace": { source: { source: "directory", path: REPO_ROOT } } },
        enableAllProjectMcpServers: false,
      }, null, 2));
      // Worker cwd project settings — pin intercom's redis addr to the ephemeral instance (the ONLY reliable
      // channel; CC clobbers a bare env var with this project-level default injection — S5 P5).
      mkdirSync(join(workerCwd, ".claude"), { recursive: true });
      writeFileSync(join(workerCwd, ".claude", "settings.json"), JSON.stringify({
        pluginConfigs: { "intercom@xps-marketplace": { options: { STORAGE_BACKEND: redisUrl } } },
      }, null, 2));
      // Register + install intercom into the SEEDED config dir (local directory marketplace; no network, not
      // billed). The `--config` flags are REQUIRED: an unconfigured RUNTIME makes the SessionStart hook fail
      // ("Plugin option RUNTIME isn't set") so the worker never registers (S5 P5).
      const cliEnv = { ...process.env, CLAUDE_CONFIG_DIR: cfgDir };
      execFileSync("claude", ["plugin", "marketplace", "add", REPO_ROOT], { env: cliEnv, stdio: "ignore" });
      execFileSync("claude", ["plugin", "install", "intercom@xps-marketplace", "--config", "RUNTIME=bun", "--config", `STORAGE_BACKEND=${redisUrl}`], { env: cliEnv, stdio: "ignore" });

      // ── Build the spawn invocation via the REAL rc-bridge seams, then launch the worker.
      const sessionIngressToken = `sk-ant-si-fake-${randomUUID()}`;
      const sdkUrl = sdkUrlFor({ port: DATA_PORT, sessionId: SID });
      const spawnFields = spawnFieldsFor({ sessionId: SID, sdkUrl, sessionIngressToken, epoch: 1, identity: work });
      const { buildSpawnInvocation } = await import("../../rc-bridge/broker/orchestrator.mjs");
      const inv: any = buildSpawnInvocation(spawnFields);
      scratchDir = inv.mcpConfigPath ? join(inv.mcpConfigPath, "..") : undefined;
      worker = nodeSpawn(inv.bin, inv.args, { ...inv.options, stdio: ["ignore", "pipe", "pipe"] });
      worker.on("error", (e) => console.error("[BP6 live] worker spawn error:", e.message));
      // eslint-disable-next-line no-console
      console.log(`[BP6 live] spawned real bridge worker for ${SID}; ns=${ns} port=${port}; waiting for connect…`);

      // ── Boot the worker: SessionStart (intercom registration) fires at the FIRST turn's START. A trivial
      // turn drives it; registration + system/init happen at the start, so we don't depend on the reply.
      await Promise.race([ready.promise, sleep(45_000).then(() => Promise.reject(new Error("worker did not connect (sse-open) in 45s")))]);
      await app.fetch(new Request(`${base}/v1/sessions/${SID}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "Reply with exactly: BOOTED" }] }] }) }));
      // Await the turn result (best-effort — the mesh oracles below never read the reply; a long boot is fine).
      await Promise.race([result.promise, sleep(180_000).then(() => Promise.reject(new Error("no turn result in 180s")))]);

      // ── §4.2a reconciliation: ma-api recorded the worker's self-assigned claude sid from its system/init.
      let maSid: string | null = null;
      for (let i = 0; i < 30 && !maSid; i++) {
        maSid = (readRuntime(app.store.getSession(SID)!).claude_session_id as string) ?? null;
        if (!maSid) await sleep(1000);
      }
      // eslint-disable-next-line no-console
      console.log(`[BP6 live] ma:runtime.claude_session_id (reconciled) = ${maSid}`);
      expect(typeof maSid).toBe("string"); // the reconciliation channel fired (BP9's live counterpart)

      // ── ORACLE 1 (mesh registration + cross-check): poll the ephemeral redis DIRECTLY until the worker's
      // self record appears UNDER THE SID ma-api RECORDED. That the mesh registered under exactly ma-api's
      // reconciled sid IS the two-system cross-check (neither could fabricate the other's record).
      let registered = false;
      for (let i = 0; i < 90 && !registered; i++) {
        registered = Number(await oracle.send("EXISTS", [selfKey(maSid!)])) === 1;
        if (!registered) await sleep(1000);
      }
      const selfExists = Number(await oracle.send("EXISTS", [selfKey(maSid!)]));
      const beatExists = Number(await oracle.send("EXISTS", [beatKey(maSid!)]));
      const aliasesHash = (await oracle.send("HGETALL", [aliasesKey])) as Record<string, string>;
      // eslint-disable-next-line no-console
      console.log(`[BP6 live] oracle: registered=${registered} self=${selfExists} beat=${beatExists} aliases=${JSON.stringify(aliasesHash)}`);
      expect(registered).toBe(true);          // registered in the mesh (self record written by the hook)
      expect(selfExists).toBe(1);
      expect(beatExists).toBe(1);             // liveness beat → the mesh sees the peer ONLINE
      const aliasEntry = Object.entries(aliasesHash ?? {}).find(([, v]) => { try { return JSON.parse(v).sid === maSid; } catch { return false; } });
      expect(aliasEntry).toBeDefined();       // an alias points at the peer's sid
      const workerAlias = aliasEntry![0];
      expect(JSON.parse(aliasEntry![1]).sid).toBe(maSid); // CROSS-CHECK: mesh's sid == ma-api's recorded sid

      // ── ORACLE 2 (reachability): an INDEPENDENT intercom identity sends the worker BY ALIAS; the message must
      // land in the worker's durable redis inbox. Ground-truth is the inbox HASH, never the worker saying so.
      const nonce = Math.random().toString(36).slice(2, 10);
      const sendReceipt = await sendMessage({ from: "bp6-oracle-sender", fromSid: "bp6-oracle-sid", to: workerAlias, body: `mesh-reach ${nonce}` });
      // eslint-disable-next-line no-console
      console.log(`[BP6 live] independent send -> ${workerAlias}: ${JSON.stringify(sendReceipt).slice(0, 120)}`);
      const inbox = (await oracle.send("HGETALL", [inboxNewHKey(maSid!)])) as Record<string, string>;
      const inboxMsgs = Object.values(inbox ?? {}).map((v) => JSON.parse(v));
      // eslint-disable-next-line no-console
      console.log(`[BP6 live] worker inbox(new) count=${inboxMsgs.length} bodies=${JSON.stringify(inboxMsgs.map((m) => m.body))}`);
      const landed = inboxMsgs.find((m) => typeof m.body === "string" && m.body.includes(nonce));
      expect(landed).toBeDefined();
      expect(landed.from).toBe("bp6-oracle-sender");
      expect(landed.from_sid).toBe("bp6-oracle-sid");
    } finally {
      try { worker?.kill("SIGTERM"); } catch { /* best-effort */ }
      for (const s of app.store.listSessions({ limit: 1000 })) {
        try { await app.fetch(new Request(`${base}/v1/sessions/${s.id}/archive`, { method: "POST" })); } catch { /* best-effort */ }
      }
      try { await client?.close(); } catch { /* best-effort */ }
      try { ingress?.stop(); } catch { /* best-effort */ }
      try { await app.shutdown(); } catch { /* best-effort */ }
      server.stop(true);
      try { await closeIntercomRedis(); } catch { /* best-effort */ }
      try { if (oracle) { await oracle.send("FLUSHALL", []); oracle.close(); } } catch { /* best-effort */ }
      try { redis?.proc.kill(); } catch { /* best-effort */ }
      // Restore env exactly (never leak the ephemeral backend / project dir into the shared process).
      for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      __resetRepoKey();
      if (scratchDir) { try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
      for (const d of [findings, dataDir, redisRoot, workerCwd, engineDir]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
    }
  },
  360_000,
);
