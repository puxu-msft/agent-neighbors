import { test, expect, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";

// Transparent-id — the identity + callback INJECTION mechanics, driven through the REAL buildServer surface
// against the $0 argv+env-echoing fake. The oracle is EXTERNAL: the config file claude was actually spawned
// with, the child's real spawn env (echoed by the fake), and the persisted SessionObj — never a tool's own
// echo. The callback credential is the worker's OWN ma id (MA_MCP_SESSION), a non-secret stable identifier —
// no token registry, no re-mint.
//
// callback-capable peers are spawned via `spawn_peer` (the ONLY origin that flags callback-capability — it
// rides in the TRUSTED sopts, never the wire body). A plain /v1 create is NOT callback-capable (F3).

const ARGV_ENV = ["node", `${import.meta.dir}/fixtures/fake-claude-argv-env.mjs`];
const RESUME_MISS_ARGV_ENV = ["node", `${import.meta.dir}/fixtures/fake-claude-resume-miss-argv-env.mjs`];

const apps: Array<{ shutdown: () => Promise<void>; stop: () => void }> = [];
afterEach(async () => {
  for (const a of apps.splice(0)) { try { await a.shutdown(); } catch {} try { a.stop(); } catch {} }
});

function startBackend(salt: string, claudeArgv: string[] = ARGV_ENV, dataDir?: string) {
  const app = buildServer({ claudeArgv, salt, dataDir });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  apps.push({ shutdown: app.shutdown, stop: () => server.stop(true) });
  return { app, base: `http://localhost:${server.port}` };
}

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

type App = ReturnType<typeof startBackend>["app"];

// POST one user.message and return the parsed facts of the NEWEST agent.message (so a reawaken turn's
// echo — not turn 1's — is observed). Waits until an agent.message beyond the pre-send count lands.
async function driveLatestFacts(app: App, base: string, id: string): Promise<any> {
  const before = ((await (await app.fetch(new Request(`${base}/v1/sessions/${id}/events`))).json()).data as any[])
    .filter((e) => e.type === "agent.message").length;
  await app.fetch(new Request(`${base}/v1/sessions/${id}/events`, { method: "POST", body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] }) }));
  const t0 = Date.now();
  for (;;) {
    const hist = (await (await app.fetch(new Request(`${base}/v1/sessions/${id}/events`))).json()).data as any[];
    const msgs = hist.filter((e) => e.type === "agent.message");
    if (msgs.length > before) return JSON.parse(msgs[msgs.length - 1].content[0].text);
    if (Date.now() - t0 > 5000) throw new Error("timeout waiting for a new agent.message");
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** The value immediately following the first `flag` occurrence in argv (presence + adjacency oracle). */
function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Read + parse the --mcp-config file claude was spawned with (from the echoed argv). */
function mcpConfigFromArgv(argv: string[]): any | undefined {
  const path = valueAfter(argv, "--mcp-config");
  return path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

test("callback-capable peer: env carries own-id (MA_MCP_SESSION==id)/url/parent; --mcp-config merges ma-peers (literal ${VAR}) + own servers", async () => {
  const { app, base } = startBackend("s5p2-cb");
  const { client } = await connect(base, "spawner");
  // Pass an own mcp_server so we can prove the MERGE (agent's own + ma-peers) — not a replace.
  const out = await callJson(client, "spawn_peer", { mcp_servers: [{ name: "docs", type: "url", url: "https://docs.example" }] });
  const id = out.session_id as string;
  const facts = await driveLatestFacts(app, base, id);

  // (1) the callback credential env is present at the REAL spawn point — the worker's OWN ma id (non-secret)
  expect(facts.MA_MCP_SESSION).toBe(id); // transparent-id: the credential IS this session's own ma id
  expect(facts.MA_MCP_URL).toMatch(/^http:\/\/127\.0\.0\.1:/); // loopback callback base
  expect(facts.MA_PARENT_SESSION_ID).toBe("operator"); // operator-driven spawn (no worker caller)
  expect(facts.CLAUDE_CODE_REMOTE_SESSION_ID).toBe(id); // always-on OWN ma id

  // (2) the --mcp-config file merges ma-peers (literal ${VAR}) alongside the agent's own `docs` server
  const cfg = mcpConfigFromArgv(facts.argv);
  expect(cfg).toBeDefined();
  expect(cfg.mcpServers["docs"]).toBeDefined();
  const peers = cfg.mcpServers["ma-peers"];
  expect(peers.type).toBe("http");
  expect(peers.url).toBe("${MA_MCP_URL}/mcp"); // literal — claude interpolates from the child env
  expect(peers.headers["X-MA-Peer-Session"]).toBe("${MA_MCP_SESSION}"); // non-secret identity header, no Authorization
  expect(peers.headers.Authorization).toBeUndefined();

  // (3) the injected id IS the session's own ma id — resolvable via the /v1 wire to a real callback session
  //     carrying a tree_id (external oracle; the id is non-secret so it legitimately rides the /v1 wire).
  const sess = await (await app.fetch(new Request(`${base}/v1/sessions/${id}`))).json();
  const rt = JSON.parse(sess.metadata["ma:runtime"]);
  expect(typeof rt.tree_id).toBe("string"); // a real callback session (only a callback spawn persists a tree_id)
  expect(rt.parent).toBe("operator");

  await client.close();
}, 15000);

test("callback-capable peer: the identity system-prompt line is appended (own id + ma-peers capability)", async () => {
  const { app, base } = startBackend("s5p2-idprompt");
  const { client } = await connect(base, "spawner");
  const out = await callJson(client, "spawn_peer");
  const id = out.session_id as string;
  const facts = await driveLatestFacts(app, base, id);
  const sysPrompt = valueAfter(facts.argv, "--append-system-prompt");
  expect(sysPrompt).toBeDefined();
  expect(sysPrompt).toContain(id); // its own identity
  expect(sysPrompt).toContain("mcp__ma-peers__*"); // the callback capability, factually stated
  await client.close();
}, 15000);

test("F3 regression: a /v1-created (operator) cloud worker gets NO ma-peers + NO callback env + NO dangling ${VAR}", async () => {
  const { app, base } = startBackend("s5p2-f3");
  // A plain /v1 create — no callback-capability signal (it can't come from the wire).
  const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", body: JSON.stringify({ name: "a", model: "claude-opus-4-8" }) }))).json();
  const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", body: JSON.stringify({ config: { type: "cloud" } }) }))).json();
  const sess = await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  const facts = await driveLatestFacts(app, base, sess.id);

  // NO callback env injected
  expect(facts.MA_MCP_SESSION).toBeNull();
  expect(facts.MA_MCP_URL).toBeNull();
  expect(facts.MA_PARENT_SESSION_ID).toBeNull();
  expect(facts.CLAUDE_CODE_REMOTE_SESSION_ID).toBeNull();
  // The agent declared no mcp_servers → NO --mcp-config file at all (unchanged pre-S5 behaviour).
  expect(facts.argv).not.toContain("--mcp-config");
  // Its ma:runtime carries NO callback tuple (no tree_id/parent/depth).
  const rt = JSON.parse(sess.metadata["ma:runtime"]);
  expect(rt.tree_id).toBeUndefined();
  expect(rt.parent).toBeUndefined();
}, 15000);

test("F3: a /v1 worker WITH its own mcp_servers gets a parseable config of ONLY its own servers (no ${VAR})", async () => {
  const { app, base } = startBackend("s5p2-f3own");
  const agent = await (await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", body: JSON.stringify({ name: "a", model: "claude-opus-4-8", mcp_servers: [{ name: "docs", type: "url", url: "https://docs.example" }] }) }))).json();
  const env = await (await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", body: JSON.stringify({ config: { type: "cloud" } }) }))).json();
  const sess = await (await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }))).json();
  const facts = await driveLatestFacts(app, base, sess.id);
  const cfg = mcpConfigFromArgv(facts.argv);
  expect(cfg.mcpServers["docs"]).toBeDefined();
  expect(cfg.mcpServers["ma-peers"]).toBeUndefined(); // NOT callback-capable → no ma-peers
  expect(JSON.stringify(cfg)).not.toContain("${MA_MCP"); // no dangling placeholder → its servers parse
}, 15000);

test("allowlist mode: a callback-capable peer's --allowedTools includes mcp__ma-peers__*", async () => {
  const prev = process.env.MA_WORKER_CONFIG_MODE;
  process.env.MA_WORKER_CONFIG_MODE = "allowlist";
  try {
    const { app, base } = startBackend("s5p2-allow");
    const { client } = await connect(base, "spawner");
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const facts = await driveLatestFacts(app, base, id);
    expect(facts.argv).toContain("--strict-mcp-config");
    const allowed = valueAfter(facts.argv, "--allowedTools") ?? "";
    expect(allowed.split(",")).toContain("mcp__ma-peers__*");
    await client.close();
  } finally {
    if (prev === undefined) delete process.env.MA_WORKER_CONFIG_MODE;
    else process.env.MA_WORKER_CONFIG_MODE = prev;
  }
}, 15000);

test("transparent-id: the callback credential is the NON-SECRET own ma id (MA_MCP_SESSION==id); ma:runtime carries {parent,depth,tree_id}", async () => {
  const { app, base } = startBackend("s5p2-role4");
  const { client } = await connect(base, "spawner");
  const out = await callJson(client, "spawn_peer");
  const id = out.session_id as string;
  const facts = await driveLatestFacts(app, base, id);
  // The callback credential is the session's OWN ma id — no secret token anywhere.
  expect(facts.MA_MCP_SESSION).toBe(id);
  const sess = await (await app.fetch(new Request(`${base}/v1/sessions/${id}`))).json();
  // The id legitimately appears in the SessionObj (it IS the session id) — non-secret by design (no leak concern).
  expect(sess.id).toBe(id);
  // The NON-SECRET runtime tuple IS persisted for reawaken.
  const rt = JSON.parse(sess.metadata["ma:runtime"]);
  expect(rt.parent).toBe("operator");
  expect(typeof rt.depth).toBe("number");
  expect(typeof rt.tree_id).toBe("string");
  await client.close();
}, 15000);

test("reawaken (--resume site): a hibernated callback-capable peer re-injects the SAME stable id + re-writes the ma-peers config", async () => {
  const prevIdle = process.env.MA_IDLE_MS;
  process.env.MA_IDLE_MS = "250"; // hibernate promptly after the turn settles
  try {
    const { app, base } = startBackend("s5p2-reawaken");
    const { client } = await connect(base, "spawner");
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const facts1 = await driveLatestFacts(app, base, id);
    expect(facts1.MA_MCP_SESSION).toBe(id);

    // Wait for hibernation (idle-reclaim hibernates the resumable session).
    const t0 = Date.now();
    for (;;) {
      const s = await (await app.fetch(new Request(`${base}/v1/sessions/${id}`))).json();
      if (JSON.parse(s.metadata["ma:runtime"]).hibernated) break;
      if (Date.now() - t0 > 5000) throw new Error("session did not hibernate");
      await new Promise((r) => setTimeout(r, 50));
    }

    // Turn 2 reawakens via --resume → the fake echoes the reawaken spawn's argv + env.
    const facts2 = await driveLatestFacts(app, base, id);
    expect(facts2.argv).toContain("--resume"); // reawaken path
    expect(facts2.MA_MCP_SESSION).toBe(id); // STABLE across reawaken — no re-mint (it IS the session id)
    // The ma-peers config was re-written for the reawakened worker (transparent-id header).
    const cfg = mcpConfigFromArgv(facts2.argv);
    expect(cfg.mcpServers["ma-peers"].headers["X-MA-Peer-Session"]).toBe("${MA_MCP_SESSION}");
    expect(facts2.CLAUDE_CODE_REMOTE_SESSION_ID).toBe(id);
    await client.close();
  } finally {
    if (prevIdle === undefined) delete process.env.MA_IDLE_MS;
    else process.env.MA_IDLE_MS = prevIdle;
  }
}, 20000);

test("reawaken (A3f fresh-fallback site): a purged-transcript reawaken re-injects the SAME stable id + re-writes ma-peers on the fresh spawn", async () => {
  const prevIdle = process.env.MA_IDLE_MS;
  process.env.MA_IDLE_MS = "250";
  try {
    // The resume-miss fixture: --resume dies with the "No conversation found" signature → onResumeMiss
    // re-spawns FRESH (--session-id), which echoes its argv + callback env.
    const { app, base } = startBackend("s5p2-a3f", RESUME_MISS_ARGV_ENV);
    const { client } = await connect(base, "spawner");
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const facts1 = await driveLatestFacts(app, base, id);
    expect(facts1.MA_MCP_SESSION).toBe(id);

    const t0 = Date.now();
    for (;;) {
      const s = await (await app.fetch(new Request(`${base}/v1/sessions/${id}`))).json();
      if (JSON.parse(s.metadata["ma:runtime"]).hibernated) break;
      if (Date.now() - t0 > 5000) throw new Error("session did not hibernate");
      await new Promise((r) => setTimeout(r, 50));
    }

    // Turn 2: --resume misses → onResumeMiss re-spawns FRESH + emits session.reawaken_fresh. The
    // triggering inbound went to the (now dead) resume child and is NOT replayed (documented A3f), so we
    // wait for the reawaken_fresh signal, then drive turn 3 which the FRESH worker actually echoes.
    await app.fetch(new Request(`${base}/v1/sessions/${id}/events`, { method: "POST", body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "wake" }] }] }) }));
    const tw = Date.now();
    for (;;) {
      const hist = (await (await app.fetch(new Request(`${base}/v1/sessions/${id}/events`))).json()).data as any[];
      if (hist.some((e) => e.type === "session.reawaken_fresh")) break;
      if (Date.now() - tw > 5000) throw new Error("no session.reawaken_fresh (A3f fresh-fallback did not fire)");
      await new Promise((r) => setTimeout(r, 30));
    }
    const facts2 = await driveLatestFacts(app, base, id); // turn 3 → the fresh worker echoes its spawn
    expect(facts2.argv).toContain("--session-id"); // the FRESH fallback path (not --resume)
    expect(facts2.argv).not.toContain("--resume");
    expect(facts2.MA_MCP_SESSION).toBe(id); // stable on the fallback too — the credential IS the session id
    const cfg = mcpConfigFromArgv(facts2.argv);
    expect(cfg.mcpServers["ma-peers"].url).toBe("${MA_MCP_URL}/mcp");
    expect(facts2.CLAUDE_CODE_REMOTE_SESSION_ID).toBe(id);
    await client.close();
  } finally {
    if (prevIdle === undefined) delete process.env.MA_IDLE_MS;
    else process.env.MA_IDLE_MS = prevIdle;
  }
}, 20000);
