import { test, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { buildServer } from "../routes/server";

// S3 Phase 4 — A5 POSITIVE inheritance probe ($0). The A5 acceptance is a POSITIVE property, NOT a
// negation: assert a specific operator-side config (a seeded CLAUDE_CONFIG_DIR) is STILL VISIBLE inside
// a default-`inherit` worker. A partial-inheritance bug that isolated the worker away from the operator
// config in inherit mode must FAIL this test — that is the whole point (inverse of "assert absence").
//
// The $0 level: real "the operator plugin actually loads + its tool is callable" needs real claude (the
// gated smoke, test/agent-config.live.test.ts). Here we prove the property at the OBSERVABLE-CONFIG
// boundary via the combined argv+env echoing fake: with mode=inherit (Task 3 emits NO CLAUDE_CONFIG_DIR
// override), the child env must STILL carry the CLAUDE_CONFIG_DIR the server was started with — inherited
// through `{ ...process.env }`, not stripped. This tests shipped Task-3 behaviour, so it is GREEN.

const ARGV_ENV_FIXTURE = ["node", `${import.meta.dir}/fixtures/fake-claude-argv-env.mjs`];

// Independent oracle: values that immediately follow each `flag` occurrence (presence + adjacency, not a
// byte-pinned template). Mirrors worker-config-mode.test.ts / config-tools.test.ts.
function valuesAfter(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]!);
  return out;
}

const apps: Array<{ shutdown: () => Promise<void> }> = [];
afterEach(async () => {
  for (const a of apps.splice(0)) { try { await a.shutdown(); } catch { /* best-effort */ } }
});

function makeApp(salt: string, dataDir?: string) {
  const app = buildServer({ claudeArgv: ARGV_ENV_FIXTURE, salt, dataDir });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof makeApp>;

async function createAgent(app: App, opts: { model?: string; system?: string; tools?: unknown[] } = {}) {
  return await (await app.fetch(new Request("http://x/v1/agents", {
    method: "POST",
    body: JSON.stringify({ name: "t", model: opts.model ?? "claude-opus-4-8", system: opts.system, tools: opts.tools ?? [] }),
  }))).json();
}
async function createEnv(app: App, config: Record<string, unknown> = { type: "cloud" }) {
  return await (await app.fetch(new Request("http://x/v1/environments", { method: "POST", body: JSON.stringify({ config }) }))).json();
}
async function createSession(app: App, body: Record<string, unknown>) {
  return await (await app.fetch(new Request("http://x/v1/sessions", { method: "POST", body: JSON.stringify(body) }))).json();
}

// Drive one user.message; poll the durable event log until the echoing agent.message arrives; return
// the parsed { argv, cwd, configDir } the child actually spawned with.
async function drive(app: App, sessionId: string): Promise<{ argv: string[]; cwd: string; configDir: string | null }> {
  await app.fetch(new Request(`http://x/v1/sessions/${sessionId}/events`, { method: "POST", body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] }) }));
  const t0 = Date.now();
  for (;;) {
    const hist = await (await app.fetch(new Request(`http://x/v1/sessions/${sessionId}/events`))).json();
    const msg = hist.data.find((e: any) => e.type === "agent.message");
    if (msg) return JSON.parse(msg.content[0].text);
    if (Date.now() - t0 > 4000) throw new Error("timeout waiting for agent.message");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Set/restore MA_WORKER_CONFIG_MODE around a body so no value leaks into sibling tests (S1 pattern).
async function withMode(mode: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.MA_WORKER_CONFIG_MODE;
  if (mode === undefined) delete process.env.MA_WORKER_CONFIG_MODE;
  else process.env.MA_WORKER_CONFIG_MODE = mode;
  try { await fn(); }
  finally {
    if (prev === undefined) delete process.env.MA_WORKER_CONFIG_MODE;
    else process.env.MA_WORKER_CONFIG_MODE = prev;
  }
}

// A5 POSITIVE probe: seed an operator config dir, start the server with CLAUDE_CONFIG_DIR pointing at it,
// and assert a default-inherit worker STILL sees that exact dir. This is the positive inverse of the
// N1/A5 negation tests (which assert NO --allowedTools): here we assert config PRESENCE is inherited.
test("A5 positive: inherit does NOT strip the operator's CLAUDE_CONFIG_DIR — the worker inherits it", async () => {
  // Seed a fake operator config dir with a marker settings.json (stand-in for an operator plugin/MCP
  // entry a real worker would load). At the $0 level the marker's ON-DISK presence is not the oracle —
  // the oracle is that the child env still POINTS at this dir; the "plugin actually loads" is the smoke.
  const seeded = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-a5-operator-`));
  fs.writeFileSync(`${seeded}/settings.json`, JSON.stringify({ marker: "operator-visible-in-worker" }));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = seeded;
  try {
    await withMode(undefined, async () => {
      const app = makeApp("a5-inherit");
      const agent = await createAgent(app);
      const env = await createEnv(app);
      const session = await createSession(app, { agent: agent.id, environment_id: env.id });
      const facts = await drive(app, session.id);

      // POSITIVE assertion: the child STILL carries the operator's config dir — inherited via
      // { ...process.env }, NOT overridden/stripped. A worker that isolated inherit-mode away from the
      // operator config would echo null (or a different dir) here and FAIL.
      expect(facts.configDir).toBe(seeded);
      // And inherit stays strip-nothing: no allowlist narrowing (so the operator's tools survive too).
      expect(facts.argv).not.toContain("--allowedTools");
      expect(facts.argv).not.toContain("--strict-mcp-config");
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(seeded, { recursive: true, force: true });
  }
});

// A5 companion: env.config permission_mode + add_dirs compose end-to-end from the environment config,
// through cloud-create, to the REAL child spawn argv (argv.test unit-pins the builder; this pins the
// server-level flow). Asserted in the default inherit mode.
test("A5: permission_mode + add_dirs flow from env.config through to the real child argv (inherit)", async () => {
  await withMode(undefined, async () => {
    const app = makeApp("a5-compose");
    const agent = await createAgent(app);
    const env = await createEnv(app, { type: "cloud", permission_mode: "acceptEdits", add_dirs: ["/tmp/a5-x", "/tmp/a5-y"] });
    const session = await createSession(app, { agent: agent.id, environment_id: env.id });
    const facts = await drive(app, session.id);

    expect(valuesAfter(facts.argv, "--permission-mode")).toContain("acceptEdits");
    expect(valuesAfter(facts.argv, "--add-dir")).toEqual(["/tmp/a5-x", "/tmp/a5-y"]);
  });
});
