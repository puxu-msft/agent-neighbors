import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// Independent oracle: collect the values that immediately follow each `flag`
// occurrence in an argv. Property check (presence + adjacency), not a byte-pinned
// template — mirrors test/argv.ts's valuesAfter.
function valuesAfter(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === flag) out.push(argv[i + 1]!);
  return out;
}

// Drive one user turn through a REAL Session spawn point (the argv-echoing fake claude)
// and return the argv the child was actually spawned with. This observes tool-flag
// resolution at the true spawn boundary, not a mocked builder.
async function spawnedArgv(opts: { tools?: unknown[]; customTools?: unknown[] }): Promise<string[]> {
  const app = buildServer({
    claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude-argv.mjs`],
    salt: "a4c",
  });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, {
      method: "POST", headers: H,
      body: JSON.stringify({ name: "t", model: "claude-opus-4-8", tools: opts.tools ?? [] }),
    })).json();
    const env = await (await fetch(`${base}/v1/environments`, {
      method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }),
    })).json();
    const sessionBody: Record<string, unknown> = { agent: agent.id, environment_id: env.id };
    if (opts.customTools) sessionBody.custom_tools = opts.customTools;
    const session = await (await fetch(`${base}/v1/sessions`, {
      method: "POST", headers: H, body: JSON.stringify(sessionBody),
    })).json();

    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const events: any[] = [];
    const collect = (async () => {
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, sep); buf = buf.slice(sep + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine) { try { events.push(JSON.parse(dataLine.slice(6))); } catch {} }
        }
        if (events.some((e) => e.type === "agent.message")) break;
      }
    })();

    await fetch(`${base}/v1/sessions/${session.id}/events`, {
      method: "POST", headers: H,
      body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] }),
    });
    await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000))]);
    reader.cancel().catch(() => {});
    const msg = events.find((e) => e.type === "agent.message");
    const payload = JSON.parse(msg.content[0].text); // fake-claude-argv echoes {argv,cwd}
    return payload.argv as string[];
  } finally {
    server.stop(true);
  }
}

// A4c / N1 — THE load-bearing guard. custom-tool.e2e uses an agent with NO tools, so
// it can't catch --allowedTools stripping custom_tools. Here we set agent tools AND
// custom_tools together: inherit mode (default) must emit NO --allowedTools, or every
// inherited + custom (mcp__acp-custom__*) tool becomes un-callable (A5 regression).
test("A4c: inherit mode emits NO --allowedTools even with agent tools + custom_tools present", async () => {
  const argv = await spawnedArgv({
    tools: [{ type: "agent_toolset_20260401", configs: [{ name: "read", enabled: true }], default_config: { enabled: true } }],
    customTools: [{ name: "get_thing", description: "Gets a thing" }],
  });
  // KEY assertion: the inherit path never restricts to an allowlist.
  expect(argv).not.toContain("--allowedTools");
});

// N1 mapping: a built-in tool with enabled:false lands in --disallowedTools (any mode).
test("A4c: agent tool with enabled:false => --disallowedTools contains it", async () => {
  const argv = await spawnedArgv({
    tools: [{ type: "agent_toolset_20260401", configs: [{ name: "bash", enabled: false }], default_config: { enabled: true } }],
    customTools: [{ name: "get_thing", description: "Gets a thing" }],
  });
  const disallowed = valuesAfter(argv, "--disallowedTools");
  expect(disallowed.length).toBe(1);
  // Case-insensitive contains: the SDK-name -> claude-CLI-name map is PROVISIONAL
  // (bash -> Bash); assert the disabled tool is referenced without pinning the case.
  expect(disallowed[0]!.toLowerCase()).toContain("bash");
  // Still no allowlist in inherit mode.
  expect(argv).not.toContain("--allowedTools");
});

// No tools + no custom_tools => no tool flags at all (regression anchor: the pre-S3
// argv is untouched when the agent carries nothing to resolve).
test("A4c: agent with no tools emits neither --allowedTools nor --disallowedTools", async () => {
  const argv = await spawnedArgv({ tools: [] });
  expect(argv).not.toContain("--allowedTools");
  expect(argv).not.toContain("--disallowedTools");
});
