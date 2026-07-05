import { test, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { buildServer } from "../routes/server";

// S1 Phase 3 — POST /v1/sessions (cloud path) resolves + persists per-session runtime identity
// (claude session-id, cwd, spawn_mode) WITHOUT diverging the SDK wire response. These are
// server-level tests: they drive the real handler and observe the child argv/cwd at a REAL spawn
// point via an argv-echoing fake-claude (test/fixtures/fake-claude-argv.mjs).

const ARGV_FIXTURE = ["node", `${import.meta.dir}/fixtures/fake-claude-argv.mjs`];

// Independent wire oracle (NOT ma's own shape): the SDK BetaManagedAgentsSession top-level keys
// (node_modules/@anthropic-ai/sdk/.../sessions.d.ts). The returned SessionObj's keys must be a
// SUBSET of this set — the SDK may declare keys ma omits (e.g. deployment_id?), which is fine.
const SDK_SESSION_KEYS = new Set([
  "id", "agent", "archived_at", "created_at", "environment_id", "metadata",
  "outcome_evaluations", "resources", "stats", "status", "title", "type",
  "updated_at", "usage", "vault_ids", "deployment_id",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const apps: Array<{ shutdown: () => Promise<void> }> = [];
afterEach(async () => {
  for (const a of apps.splice(0)) { try { await a.shutdown(); } catch { /* best-effort */ } }
});

function makeApp(salt: string, argv: string[] = ARGV_FIXTURE) {
  const app = buildServer({ claudeArgv: argv, salt });
  apps.push(app);
  return app;
}

type App = ReturnType<typeof makeApp>;

async function createAgent(app: App) {
  return await (await app.fetch(new Request("http://x/v1/agents", { method: "POST", body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) }))).json();
}
async function createEnv(app: App, config: Record<string, unknown> = { type: "cloud" }) {
  return await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", body: JSON.stringify({ config }) }))).json();
}
async function createSession(app: App, body: Record<string, unknown>) {
  const res = await app.fetch(new Request("http://x/v1/sessions", { method: "POST", body: JSON.stringify(body) }));
  return { res, json: await res.json() };
}

// Drive a user.message and poll the durable event log until the argv-echoing agent.message arrives;
// return the parsed { argv, cwd } the child actually spawned with.
async function driveAndReadChildFacts(app: App, sessionId: string): Promise<{ argv: string[]; cwd: string }> {
  await app.fetch(new Request(`http://x/v1/sessions/${sessionId}/events`, { method: "POST", body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] }) }));
  const t0 = Date.now();
  for (;;) {
    const hist = await (await app.fetch(new Request(`http://x/v1/sessions/${sessionId}/events`))).json();
    const msg = hist.data.find((e: any) => e.type === "agent.message");
    if (msg) return JSON.parse(msg.content[0].text);
    if (Date.now() - t0 > 3000) throw new Error("timeout waiting for agent.message");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// (i) caller-supplied claude_session_id → injected into the child argv AND persisted in ma:runtime.
test("POST with claude_session_id injects --session-id into the child argv and persists it in ma:runtime", async () => {
  const app = makeApp("id-i");
  const agent = await createAgent(app);
  const env = await createEnv(app);
  const { json: session } = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "X" });

  expect(JSON.parse(session.metadata["ma:runtime"]).claude_session_id).toBe("X");

  const facts = await driveAndReadChildFacts(app, session.id);
  const i = facts.argv.indexOf("--session-id");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(facts.argv[i + 1]).toBe("X");
});

// (ii) no claude_session_id → a UUID is minted, used in the argv, and persisted (re-GET matches).
test("POST without claude_session_id mints a UUID used in argv and persisted across a re-GET", async () => {
  const app = makeApp("id-ii");
  const agent = await createAgent(app);
  const env = await createEnv(app);
  const { json: session } = await createSession(app, { agent: agent.id, environment_id: env.id });

  const minted = JSON.parse(session.metadata["ma:runtime"]).claude_session_id;
  expect(minted).toMatch(UUID_RE);

  const facts = await driveAndReadChildFacts(app, session.id);
  const i = facts.argv.indexOf("--session-id");
  expect(facts.argv[i + 1]).toBe(minted);

  const got = await (await app.fetch(new Request(`http://x/v1/sessions/${session.id}`))).json();
  expect(JSON.parse(got.metadata["ma:runtime"]).claude_session_id).toBe(minted);
});

// (iii) env.config.cwd threads to the child (observed cwd) + persists; spawn_mode persists.
test("env.config.cwd threads to the child and persists; spawn_mode persists in ma:runtime", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-ident-`));
  const app = makeApp("id-iii");
  const agent = await createAgent(app);
  const env = await createEnv(app, { type: "cloud", cwd: dir, spawn_mode: "worktree" });
  const { json: session } = await createSession(app, { agent: agent.id, environment_id: env.id });

  const rt = JSON.parse(session.metadata["ma:runtime"]);
  expect(rt.cwd).toBe(dir);
  expect(rt.spawn_mode).toBe("worktree");

  const facts = await driveAndReadChildFacts(app, session.id);
  expect(facts.cwd).toBe(dir);
});

// (iv) WIRE-FIDELITY SUBSET: every returned top-level key is an SDK key, and ma:runtime is a STRING.
test("wire-fidelity: returned session keys are a subset of the SDK key set and ma:runtime is a string", async () => {
  const app = makeApp("id-iv");
  const agent = await createAgent(app);
  const env = await createEnv(app);
  const { json: session } = await createSession(app, { agent: agent.id, environment_id: env.id });

  for (const k of Object.keys(session)) expect(SDK_SESSION_KEYS.has(k)).toBe(true);
  expect(typeof session.metadata["ma:runtime"]).toBe("string");
  // S2 Phase 2: ma:runtime now additionally carries config_dir + mode (reawaken reads them back).
  // Presence-only here (env-agnostic — the resolved values are pinned in worker-config-mode.test.ts);
  // still a JSON STRING, still no new top-level SessionObj key (the subset check above).
  const rt = JSON.parse(session.metadata["ma:runtime"]);
  for (const k of ["claude_session_id", "cwd", "spawn_mode", "config_dir", "mode"]) expect(k in rt).toBe(true);
});

// (v) collision: two LIVE sessions cannot share a claude_session_id → the second POST is 409.
test("two live sessions cannot share a claude_session_id (409)", async () => {
  const app = makeApp("id-v");
  const agent = await createAgent(app);
  const env = await createEnv(app);

  const first = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "dup" });
  expect(first.res.status).toBe(200);

  const second = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "dup" });
  expect(second.res.status).toBe(409);
  expect(second.json.error.type).toBe("invalid_request_error");
});

// (v, dual) a claude_session_id freed by termination is reusable (collision is LIVE-only).
test("a claude_session_id freed by termination can be reused", async () => {
  const app = makeApp("id-vi");
  const agent = await createAgent(app);
  const env = await createEnv(app);

  const first = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "reuse" });
  expect(first.res.status).toBe(200);
  await app.fetch(new Request(`http://x/v1/sessions/${first.json.id}/archive`, { method: "POST" }));

  const second = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "reuse" });
  expect(second.res.status).toBe(200);
});

// server value wins: a caller-supplied metadata["ma:runtime"] is overwritten by the server's.
test("caller-supplied metadata[ma:runtime] is overwritten by the server-resolved runtime", async () => {
  const app = makeApp("id-vii");
  const agent = await createAgent(app);
  const env = await createEnv(app);
  const { json: session } = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "srv", metadata: { "ma:runtime": "caller-forged", keep: "me" } });

  const rt = JSON.parse(session.metadata["ma:runtime"]);
  expect(rt.claude_session_id).toBe("srv");
  expect(session.metadata.keep).toBe("me"); // unrelated caller metadata survives
});
