import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";
import { readRuntime } from "../core/runtime";
// The intercom domain lib is the SENDER side of the reachability oracle: an INDEPENDENT intercom identity
// (a distinct sid, not the worker) posts a message to the worker BY ALIAS, exercising the mesh's real
// alias->sid addressing. Ground-truth is then read straight out of redis (below), never the worker's words.
import { sendMessage } from "../../../plugins/intercom/lib/send-core.mjs";
import { __closeRedis as closeIntercomRedis } from "../../../plugins/intercom/lib/storage/redis/conn.mjs";

// S5 P5 (final impl phase) — the A7d/A7m mesh-join KEYSTONE. A real `claude` peer, spawned via the /mcp
// `spawn_peer` face into a project that ENABLES the intercom plugin, must become a genuine intercom mesh
// member: its SessionStart hook registers it in the shared redis store under claude's OWN
// CLAUDE_CODE_SESSION_ID (per intercom ARCHITECTURE §6), and it becomes reachable by name from another peer.
//
// CROSS-AGENT ORACLE (never the worker's self-report, per [[verifying-authoritative-claims]]): the mesh's
// redis store is written by the INTERCOM side (the worker's hook) and read INDEPENDENTLY here by a direct
// redis client. Two un-fakeable facts are asserted from that ground-truth:
//   (A7d registration) the worker's alias/self/beat records exist under the test namespace, AND the sid the
//     MESH recorded == the claude_session_id the ma-api engine INDEPENDENTLY recorded in ma:runtime — two
//     separate systems agreeing on the worker's identity, which neither could fabricate alone.
//   (A7d reachability) an independent intercom identity `send`s the worker BY ALIAS and the message lands in
//     the worker's durable redis inbox `<ns>:msg:inbox:<sid>:new:h` — mesh ground-truth, NOT "got it".
//
// A7-callback (worker -> /mcp send_and_wait a tree sibling) is the SEPARATE keystone already PROVEN LIVE in
// P4 (test/s5-callback-xagent.live.test.ts); P5 deliberately stays focused on its own un-shared keystone
// (intercom mesh-join) rather than re-billing a second real callback turn.
//
// ISOLATION (redis-test-namespace discipline): this stands up its OWN ephemeral redis-server on a random
// test port and a UNIQUE INTERCOM_NAMESPACE, so it NEVER touches any real mesh; both are torn down in
// `finally`. The worker's redis address is pinned via project-level `.claude/settings.json` pluginConfigs
// (Claude Code injects CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND from there; a bare env var is CLOBBERED by CC's
// default-option injection — an empirically-established constraint, see the P5 report).
//
// BILLED: it spawns ONE real `claude` turn's worth of process (the peer boots + registers; no send_and_wait
// is issued to it, so no assistant tokens are generated for the mesh-join assertions). SKIPPED by default;
// runs only under CCM_LIVE=1 AND when a redis-server binary is present. A plain `bun test` PARSES + SKIPS at
// $0 (no redis, no claude, no bill).
const REDIS_SERVER_CANDIDATES = [
  "/home/linuxbrew/.linuxbrew/bin/redis-server",
  "/usr/bin/redis-server",
  "/usr/local/bin/redis-server",
];
function findRedisServer(): string | null {
  for (const p of REDIS_SERVER_CANDIDATES) if (existsSync(p)) return p;
  try {
    return execFileSync("bash", ["-lc", "command -v redis-server || true"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}
const REDIS_SERVER = findRedisServer();
// The repo root is the intercom marketplace (this file is at <repo>/claude-remote-3rd/managed-agents-api/test).
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

const gated = process.env.CCM_LIVE === "1" && !!REDIS_SERVER;
const live = gated ? test : test.skip;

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

/** Boot an ephemeral redis-server on `port` (save-less, appendonly off) and wait until it answers. */
async function startEphemeralRedis(bin: string, port: number, dir: string) {
  const proc = Bun.spawn([bin, "--port", String(port), "--save", "", "--appendonly", "no", "--dir", dir], {
    stdout: "ignore",
    stderr: "ignore",
  });
  const url = `redis://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const c = new (Bun as any).RedisClient(url);
      await c.connect();
      await c.send("PING", []);
      c.close();
      return { proc, url };
    } catch {
      await sleep(100);
    }
  }
  try { proc.kill(); } catch { /* best-effort */ }
  throw new Error(`ephemeral redis on ${port} never became ready`);
}

live(
  "A7d/A7m mesh-join: a REAL claude peer spawned via /mcp into an intercom-enabled project registers in the mesh (redis oracle: alias/self/beat + sid==ma's claude_session_id) and is reachable by name (independent sender -> worker's redis inbox)",
  async () => {
    const port = 20000 + Math.floor(Math.random() * 15000);
    const ns = `s5-p5-mesh-${Math.random().toString(36).slice(2, 10)}`;
    const redisUrl = `redis://127.0.0.1:${port}`;
    const prefix = `intercom:{${ns}}:`;
    const aliasesKey = `${prefix}aliases`;
    const selfKey = (sid: string) => `${prefix}session:self:${sid}`;
    const beatKey = (sid: string) => `${prefix}session:self:${sid}:beat`;
    const inboxNewHKey = (sid: string) => `${prefix}msg:inbox:${sid}:new:h`;

    // Env the worker inherits (Bun.spawn passes {...process.env}). The NAMESPACE is env-only (not a
    // plugin.json userConfig option -> CC does NOT clobber it, unlike STORAGE_BACKEND). The STORAGE_BACKEND
    // env is set for THIS process's intercom lib (the reachability sender); the WORKER gets its redis addr
    // from the project-settings pluginConfigs written below (CC's injection wins over inherited env).
    const prevEnv: Record<string, string | undefined> = {
      MA_WORKER_CONFIG_MODE: process.env.MA_WORKER_CONFIG_MODE,
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE,
      CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND: process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND,
    };
    process.env.MA_WORKER_CONFIG_MODE = "isolated";
    process.env.CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE = ns;
    process.env.CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND = redisUrl;

    const redisRoot = mkdtempSync(join(tmpdir(), "p5-mesh-redis-"));
    const dataDir = mkdtempSync(join(tmpdir(), "p5-mesh-data-"));
    // Curated CLAUDE_CONFIG_DIR: enables ONLY intercom (via `claude plugin install` below), env-based auth
    // (inherited ANTHROPIC_* -> no credentials file needed), onboarding markers + project trust so headless
    // claude neither prompts nor ignores the project's pluginConfigs.
    const cfgDir = mkdtempSync(join(tmpdir(), "p5-mesh-cfg-"));
    // Worker project cwd: a temp project whose .claude/settings.json pins intercom's STORAGE_BACKEND to the
    // ephemeral redis (the ONLY reliable channel — a bare env var is clobbered by CC's default injection).
    const workerCwd = mkdtempSync(join(tmpdir(), "p5-mesh-cwd-"));

    let redis: { proc: ReturnType<typeof Bun.spawn>; url: string } | undefined;
    let oracle: any;
    let app: ReturnType<typeof buildServer> | undefined;
    let server: ReturnType<typeof Bun.serve> | undefined;
    let client: Client | undefined;
    let workerId: string | undefined;

    try {
      redis = await startEphemeralRedis(REDIS_SERVER!, port, redisRoot);
      oracle = new (Bun as any).RedisClient(redisUrl);
      await oracle.connect();

      // ── Curated config: onboarding markers + trust for BOTH the marketplace source (repo) and the worker
      // cwd (project settings only apply to a TRUSTED workspace).
      writeFileSync(
        join(cfgDir, ".claude.json"),
        JSON.stringify(
          {
            hasCompletedOnboarding: true,
            bypassPermissionsModeAccepted: true,
            firstStartTime: new Date().toISOString(),
            projects: {
              [REPO_ROOT]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
              [workerCwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
            },
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(cfgDir, "settings.json"),
        JSON.stringify(
          {
            enabledPlugins: { "intercom@xps-marketplace": true },
            extraKnownMarketplaces: {
              "xps-marketplace": { source: { source: "directory", path: REPO_ROOT } },
            },
            enableAllProjectMcpServers: false,
          },
          null,
          2,
        ),
      );
      // Worker cwd project settings — pin intercom's redis addr to the ephemeral instance (CC injects
      // CLAUDE_PLUGIN_OPTION_STORAGE_BACKEND from this for a trusted project).
      mkdirSync(join(workerCwd, ".claude"), { recursive: true });
      writeFileSync(
        join(workerCwd, ".claude", "settings.json"),
        JSON.stringify(
          { pluginConfigs: { "intercom@xps-marketplace": { options: { STORAGE_BACKEND: redisUrl } } } },
          null,
          2,
        ),
      );

      // Register + install the intercom plugin into the curated config dir (local directory marketplace; no
      // network, not billed). The `--config` flags on the FRESH install are REQUIRED: Claude Code does NOT
      // auto-apply a userConfig option's plugin.json default when resolving `${user_config.RUNTIME}` in the
      // hook command — an unconfigured RUNTIME makes the SessionStart hook fail with "Plugin option RUNTIME
      // isn't set" (empirically established, see the P5 report), so the worker never registers. Setting
      // STORAGE_BACKEND here (user-level plugin config) also pins the worker's redis to the ephemeral port.
      const cliEnv = { ...process.env, CLAUDE_CONFIG_DIR: cfgDir };
      execFileSync("claude", ["plugin", "marketplace", "add", REPO_ROOT], { env: cliEnv, stdio: "ignore" });
      execFileSync(
        "claude",
        ["plugin", "install", "intercom@xps-marketplace", "--config", "RUNTIME=bun", "--config", `STORAGE_BACKEND=${redisUrl}`],
        { env: cliEnv, stdio: "ignore" },
      );

      // ── Stand up ma-api (real claude) + an INDEPENDENT /mcp driver. A mutable holder lets the injected
      // callback URL match the real ephemeral port (P4 pattern), harmless for the mesh-join assertions.
      let appRef: ReturnType<typeof buildServer>;
      server = Bun.serve({ port: 0, fetch: (req) => appRef.fetch(req) });
      const base = `http://127.0.0.1:${server.port}`;
      app = buildServer({ claudeArgv: DEFAULT_ARGV, dataDir, mcpBaseUrl: base });
      appRef = app;

      const conn = await connect(base, "p5-mesh-driver");
      client = conn.client;

      // Spawn the REAL peer INTO the intercom-enabled project (curated config_dir + trusted worker cwd).
      const spawned = await callJson(client, "spawn_peer", { cwd: workerCwd, config: { config_dir: cfgDir } });
      workerId = spawned.session_id as string;
      expect(typeof workerId).toBe("string");

      // The claude sid ma-api INDEPENDENTLY recorded (ma:runtime). The MESH must register the SAME sid.
      const claudeSid = readRuntime(app.store.getSession(workerId)!).claude_session_id as string;
      expect(typeof claudeSid).toBe("string");

      // Boot the worker session: SessionStart (which runs intercom's registration hook) fires when the FIRST
      // turn starts, NOT on a bare spawn (empirically established). A trivial send_and_wait drives one turn;
      // registration happens at the turn's START, so we don't depend on the reply — only on the session
      // actually booting. (This is the sole billed turn; the mesh-join oracles never read its output.)
      const boot = await callJson(client, "send_and_wait", {
        session_id: workerId,
        text: "Reply with exactly: BOOTED",
        timeout_ms: 120_000,
      });
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] boot turn status=${boot.status} stop=${boot.stop_reason} text=${JSON.stringify(boot.text)}`);

      // ── ORACLE 1 (registration, A7d): poll the mesh redis DIRECTLY until the worker's self record appears
      // under claude's own sid. SessionStart's intercom hook uses bun-native redis (no npm deps) so it
      // registers within seconds — independent of the (slower) MCP-server dep install.
      let registered = false;
      for (let i = 0; i < 90 && !registered; i++) {
        registered = Number(await oracle.send("EXISTS", [selfKey(claudeSid)])) === 1;
        if (!registered) await sleep(1000);
      }
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] worker ma=${workerId} claudeSid=${claudeSid} registered=${registered} ns=${ns} port=${port}`);
      expect(registered).toBe(true); // A registered in the mesh (self record present, written by the hook)

      const selfExists = Number(await oracle.send("EXISTS", [selfKey(claudeSid)]));
      const beatExists = Number(await oracle.send("EXISTS", [beatKey(claudeSid)]));
      const aliasesHash = (await oracle.send("HGETALL", [aliasesKey])) as Record<string, string>;
      const aliasEntry = Object.entries(aliasesHash).find(([, v]) => {
        try { return JSON.parse(v).sid === claudeSid; } catch { return false; }
      });
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] oracle: self=${selfExists} beat=${beatExists} aliases=${JSON.stringify(aliasesHash)}`);
      expect(selfExists).toBe(1);            // self record (alias + version + status) written by intercom
      expect(beatExists).toBe(1);            // liveness beat -> the mesh sees the worker as ONLINE
      expect(aliasEntry).toBeDefined();      // an alias in the registry points at the worker's sid
      const workerAlias = aliasEntry![0];
      const aliasRec = JSON.parse(aliasEntry![1]);
      expect(aliasRec.sid).toBe(claudeSid);  // CROSS-CHECK: mesh's sid == ma-api's recorded claude_session_id

      // ── ORACLE 2 (reachability, A7d): an INDEPENDENT intercom identity (a distinct sid) sends the worker
      // BY ALIAS. This exercises the mesh's real alias->sid addressing; the message must land in the
      // worker's durable redis inbox. Ground-truth is the inbox HASH, NOT the worker saying anything.
      const nonce = Math.random().toString(36).slice(2, 10);
      const sendReceipt = await sendMessage({
        from: "p5-oracle-sender",
        fromSid: "p5-oracle-sid",
        to: workerAlias,
        body: `mesh-reach ${nonce}`,
      });
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] independent send -> ${workerAlias}: ${JSON.stringify(sendReceipt).slice(0, 120)}`);

      const inbox = (await oracle.send("HGETALL", [inboxNewHKey(claudeSid)])) as Record<string, string>;
      const inboxMsgs = Object.values(inbox).map((v) => JSON.parse(v));
      // eslint-disable-next-line no-console
      console.log(`[P5 LIVE] worker inbox(new) count=${inboxMsgs.length} bodies=${JSON.stringify(inboxMsgs.map((m) => m.body))}`);
      const landed = inboxMsgs.find((m) => typeof m.body === "string" && m.body.includes(nonce));
      expect(landed).toBeDefined();                   // the message reached the worker's mesh inbox
      expect(landed.from).toBe("p5-oracle-sender");   // from the independent sender (addressing worked)
      expect(landed.from_sid).toBe("p5-oracle-sid");
    } finally {
      // Terminate the whole tree so no real claude child leaks.
      if (app) {
        for (const s of app.store.listSessions({ limit: 1000, page: 0 })) {
          try {
            await app.fetch(new Request(`http://127.0.0.1:${server?.port}/v1/sessions/${s.id}/archive`, { method: "POST" }));
          } catch { /* best-effort */ }
        }
      }
      try { await client?.close(); } catch { /* best-effort */ }
      try { await app?.shutdown(); } catch { /* best-effort */ }
      try { server?.stop(true); } catch { /* best-effort */ }
      // Close the intercom lib's redis connection (opened by sendMessage), then flush + stop the ephemeral
      // redis (never touch a real mesh) and drop temp dirs.
      try { await closeIntercomRedis(); } catch { /* best-effort */ }
      try { if (oracle) { await oracle.send("FLUSHALL", []); oracle.close(); } } catch { /* best-effort */ }
      try { redis?.proc.kill(); } catch { /* best-effort */ }
      // Restore env exactly (never leak the test namespace / mode into a shared process).
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const d of [redisRoot, dataDir, cfgDir, workerCwd]) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  },
  360_000,
);
