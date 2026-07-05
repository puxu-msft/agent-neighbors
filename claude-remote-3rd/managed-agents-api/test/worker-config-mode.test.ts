import { test, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { buildServer } from "../routes/server";

// S3 Phase 3 — MA_WORKER_CONFIG_MODE (inherit/isolated/allowlist) + CLAUDE_CONFIG_DIR threading +
// full ClaudeConfig wiring. Server-level tests: drive a real turn through a REAL Session spawn point
// (the combined argv+env echoing fake-claude) and observe the child's argv AND its CLAUDE_CONFIG_DIR.
// The N1/A5 invariant is load-bearing: inherit + isolated must NEVER emit --allowedTools or
// --strict-mcp-config (a default allowlist would strip inherited + custom tools). Only allowlist does.

const ARGV_ENV_FIXTURE = ["node", `${import.meta.dir}/fixtures/fake-claude-argv-env.mjs`];

// Independent oracle: collect the values that immediately follow each `flag` occurrence in an argv
// (presence + adjacency, not a byte-pinned template). Mirrors config-tools.test.ts's valuesAfter.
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

// Drive a user.message and poll the durable event log until the echoing agent.message arrives;
// return the parsed { argv, cwd, configDir } the child actually spawned with.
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

// Set/restore MA_WORKER_CONFIG_MODE around a test body so no value leaks into sibling tests (S1 pattern).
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

// 1. inherit (default, no env var): --model present; NO --allowedTools / --strict-mcp-config;
//    CLAUDE_CONFIG_DIR unset (inherits server's ~/.claude); agent/env config flags all present.
test("inherit (default): --model + config flags present, no allowlist, CLAUDE_CONFIG_DIR unset", async () => {
  await withMode(undefined, async () => {
    const app = makeApp("wcm-inherit");
    const agent = await createAgent(app, { model: "claude-opus-4-8", system: "be helpful", tools: [{ type: "agent_toolset_20260401", configs: [{ name: "read", enabled: true }] }] });
    const env = await createEnv(app, { type: "cloud", permission_mode: "acceptEdits", add_dirs: ["/tmp/extra-a", "/tmp/extra-b"] });
    const session = await createSession(app, { agent: agent.id, environment_id: env.id });
    const facts = await drive(app, session.id);

    expect(valuesAfter(facts.argv, "--model")).toEqual(["claude-opus-4-8"]);
    expect(valuesAfter(facts.argv, "--append-system-prompt")).toContain("be helpful");
    expect(valuesAfter(facts.argv, "--permission-mode")).toContain("acceptEdits");
    expect(valuesAfter(facts.argv, "--add-dir")).toEqual(["/tmp/extra-a", "/tmp/extra-b"]);
    expect(facts.argv).not.toContain("--allowedTools");
    expect(facts.argv).not.toContain("--strict-mcp-config");
    expect(facts.configDir).toBeNull();
  });
});

// 2. isolated: CLAUDE_CONFIG_DIR set to a persistent per-session dir UNDER dataDir (keyed by the
//    claude session id), NOT the bare os.tmpdir(), and a real directory. Still NO allowlist flags.
test("isolated: CLAUDE_CONFIG_DIR is a persistent per-session dir under dataDir, no allowlist flags", async () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-wcm-iso-`));
  await withMode("isolated", async () => {
    const app = makeApp("wcm-iso", dataDir);
    const agent = await createAgent(app);
    const env = await createEnv(app);
    const session = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "iso-sess" });
    const facts = await drive(app, session.id);

    expect(facts.configDir).toBeTruthy();
    expect(facts.configDir!.startsWith(dataDir)).toBe(true); // under the persistent store dir
    expect(facts.configDir).toContain("iso-sess"); // keyed per session (S2 reawaken finds the transcript)
    expect(facts.configDir).not.toBe(os.tmpdir()); // never the bare scratch dir
    expect(fs.statSync(facts.configDir!).isDirectory()).toBe(true); // created (mkdir recursive)
    expect(facts.argv).not.toContain("--allowedTools");
    expect(facts.argv).not.toContain("--strict-mcp-config");
    expect(valuesAfter(facts.argv, "--model")).toEqual(["claude-opus-4-8"]);
  });
});

// 3. allowlist: --strict-mcp-config AND --allowedTools present; allowedTools includes the enabled
//    built-in AND the custom-tool name mcp__acp-custom__<name>; disabled tool still in --disallowedTools;
//    CLAUDE_CONFIG_DIR set.
test("allowlist: --strict-mcp-config + --allowedTools (incl. mcp__acp-custom__ names), CLAUDE_CONFIG_DIR set", async () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-wcm-allow-`));
  await withMode("allowlist", async () => {
    const app = makeApp("wcm-allow", dataDir);
    const agent = await createAgent(app, { tools: [{ type: "agent_toolset_20260401", configs: [{ name: "read", enabled: true }, { name: "bash", enabled: false }] }] });
    const env = await createEnv(app);
    const session = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "allow-sess", custom_tools: [{ name: "get_thing", description: "Gets a thing" }] });
    const facts = await drive(app, session.id);

    expect(facts.argv).toContain("--strict-mcp-config");
    expect(facts.argv).toContain("--allowedTools");
    const allowed = valuesAfter(facts.argv, "--allowedTools")[0]!;
    expect(allowed).toContain("mcp__acp-custom__get_thing"); // custom tool survives the allowlist (A4c)
    expect(allowed.toLowerCase()).toContain("read"); // enabled built-in is on the allowlist
    const disallowed = valuesAfter(facts.argv, "--disallowedTools")[0]!;
    expect(disallowed.toLowerCase()).toContain("bash"); // disabled tool still honored (any mode)
    expect(facts.configDir).toBeTruthy();
    expect(facts.configDir).toContain("allow-sess");
  });
});

// 4. N1/A5 invariant end-to-end: with agent tools AND custom_tools present, BOTH inherit and isolated
//    emit NO --allowedTools / --strict-mcp-config (a default allowlist would strip them).
test("N1/A5: inherit AND isolated emit no --allowedTools / --strict-mcp-config even with tools + custom_tools", async () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-wcm-n1-`));
  for (const mode of [undefined, "isolated"] as const) {
    await withMode(mode, async () => {
      const app = makeApp(`wcm-n1-${mode ?? "inherit"}`, dataDir);
      const agent = await createAgent(app, { tools: [{ type: "agent_toolset_20260401", configs: [{ name: "read", enabled: true }] }] });
      const env = await createEnv(app);
      const session = await createSession(app, { agent: agent.id, environment_id: env.id, custom_tools: [{ name: "get_thing" }] });
      const facts = await drive(app, session.id);
      expect(facts.argv).not.toContain("--allowedTools");
      expect(facts.argv).not.toContain("--strict-mcp-config");
    });
  }
});

// 5. --model is ALWAYS emitted, even for an otherwise-empty agent (no system/tools) in the default mode.
test("model always emitted even with an otherwise-empty agent", async () => {
  await withMode(undefined, async () => {
    const app = makeApp("wcm-model");
    const agent = await createAgent(app, { model: "claude-haiku-4-5" });
    const env = await createEnv(app);
    const session = await createSession(app, { agent: agent.id, environment_id: env.id });
    const facts = await drive(app, session.id);
    expect(valuesAfter(facts.argv, "--model")).toEqual(["claude-haiku-4-5"]);
    expect(facts.argv).not.toContain("--append-system-prompt"); // no system → no flag
  });
});

// 6. S2 Phase 2 — ma:runtime persists the RESOLVED config_dir + mode (reawaken reads them back rather
//    than recomputing; mode is read from process.env at request time so a restart would drift). inherit
//    → config_dir null + mode "inherit"; still a JSON STRING (SDK-faithful — no new top-level key).
test("inherit: ma:runtime persists config_dir=null and mode='inherit'", async () => {
  await withMode(undefined, async () => {
    const app = makeApp("wcm-rt-inherit");
    const agent = await createAgent(app);
    const env = await createEnv(app);
    const session = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "rt-inherit" });
    expect(typeof session.metadata["ma:runtime"]).toBe("string");
    const rt = JSON.parse(session.metadata["ma:runtime"]);
    expect(rt.config_dir).toBeNull();
    expect(rt.mode).toBe("inherit");
    expect(rt.claude_session_id).toBe("rt-inherit");
  });
});

// 7. isolated: ma:runtime.config_dir equals the RESOLVED persistent dir the child actually spawned with
//    (observed via the argv+env fake), and mode is "isolated". This is the reawaken contract — the
//    persisted dir must match the spawned CLAUDE_CONFIG_DIR so a --resume finds the transcript.
test("isolated: ma:runtime.config_dir equals the child's resolved CLAUDE_CONFIG_DIR and mode='isolated'", async () => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/ma-wcm-rt-iso-`));
  await withMode("isolated", async () => {
    const app = makeApp("wcm-rt-iso", dataDir);
    const agent = await createAgent(app);
    const env = await createEnv(app);
    const session = await createSession(app, { agent: agent.id, environment_id: env.id, claude_session_id: "rt-iso" });
    const facts = await drive(app, session.id);

    const rt = JSON.parse(session.metadata["ma:runtime"]);
    expect(rt.mode).toBe("isolated");
    expect(rt.config_dir).toBe(facts.configDir); // persisted == what the child spawned with
    expect(rt.config_dir).toContain("rt-iso"); // per-session, under dataDir (see test 2)
  });
});
