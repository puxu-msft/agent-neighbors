import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

// S3 Phase 4 — gated CCM_LIVE agent-config smoke. Proves the agent config is HONORED by REAL claude —
// the oracle is the MODEL's behaviour / the tool FIRING, never ma-api echoing the config back. Gated
// exactly like test/argv.live.test.ts / test/mcp-config.live.test.ts: SKIPS unless CCM_LIVE=1, so a
// plain `bun test` never spawns claude or bills the API. The controller runs the billed probe
// SEPARATELY; its findings (M1 system-flag, N1 --allowedTools semantics, --mcp-config target) feed
// Task 5's ADR. DO NOT run CCM_LIVE in Task 4 — this file must only PARSE + SKIP cleanly here.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// A throwaway MCP-over-HTTP server exposing ONE tool `ping` -> "pong" (streamable-http, JSON replies;
// hand-rolled JSON-RPC so we add NO @modelcontextprotocol/sdk dep). Copied from mcp-config.live.test.ts.
// The ORACLE is `pinged` flipping true on a real tools/call for `ping`.
function startMcpHttpServer() {
  let pinged = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("mcp-http probe", { status: 200 });
      const body = (await req.json().catch(() => null)) as { id?: unknown; method?: string; params?: { name?: string } } | null;
      const id = body?.id;
      const method = body?.method;
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "0.0.1" } });
      }
      if (typeof method === "string" && method.startsWith("notifications/")) {
        return new Response(null, { status: 202 });
      }
      if (method === "tools/list") {
        return reply({ tools: [{ name: "ping", description: "returns the string pong", inputSchema: { type: "object", properties: {} } }] });
      }
      if (method === "tools/call" && body?.params?.name === "ping") {
        pinged = true; // <-- the oracle side effect
        return reply({ content: [{ type: "text", text: "pong" }] });
      }
      return reply({});
    },
  });
  return { server, url: () => `http://localhost:${server.port}`, wasPinged: () => pinged };
}

// Stream a session's SSE, send one user message, and drive the turn to completion, auto-resolving gates:
//  - permission gates (requires_action referencing a plain tool_use) -> user.tool_confirmation allow;
//  - custom-tool gates (an agent.custom_tool_use with that id) -> user.custom_tool_result (if provided).
// Stops on end_turn idle, terminated, or the caller's stopWhen (e.g. an external oracle firing).
// Returns every collected MA event so the caller asserts on the model's actual behaviour.
async function driveTurn(
  base: string,
  sessionId: string,
  prompt: string,
  opts: { customToolResult?: string; stopWhen?: (events: any[]) => boolean; timeoutMs?: number } = {},
): Promise<any[]> {
  const sse = await fetch(`${base}/v1/sessions/${sessionId}/events/stream`, { headers: H });
  const reader = sse.body!.getReader();
  const dec = new TextDecoder();
  const events: any[] = [];
  const handled = new Set<string>();
  const post = (ev: unknown) =>
    void fetch(`${base}/v1/sessions/${sessionId}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [ev] }) });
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
        if (!dataLine) continue;
        let ev: any; try { ev = JSON.parse(dataLine.slice(6)); } catch { continue; }
        events.push(ev);
        if (ev.type === "session.status_idle" && ev.stop_reason?.type === "requires_action") {
          for (const eid of ev.stop_reason.event_ids ?? []) {
            if (handled.has(eid)) continue;
            handled.add(eid);
            const custom = events.find((e) => e.type === "agent.custom_tool_use" && e.id === eid);
            if (custom && opts.customToolResult !== undefined) {
              post({ type: "user.custom_tool_result", custom_tool_use_id: eid, content: [{ type: "text", text: opts.customToolResult }] });
            } else {
              post({ type: "user.tool_confirmation", tool_use_id: eid, result: "allow" });
            }
          }
        }
      }
      if (opts.stopWhen?.(events)) break;
      if (events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")) break;
      if (events.some((e) => e.type === "session.status_terminated")) break;
    }
  })();
  await fetch(`${base}/v1/sessions/${sessionId}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }] }) });
  await Promise.race([collect, new Promise((r) => setTimeout(r, opts.timeoutMs ?? 120000))]);
  reader.cancel().catch(() => {});
  return events;
}

function textOf(events: any[]): string {
  return events.filter((e) => e.type === "agent.message").map((e) => e.content?.map((c: any) => c.text ?? "").join("")).join("\n");
}

async function makeEnv(base: string, config: Record<string, unknown> = { type: "cloud" }) {
  return await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config }) })).json();
}
async function makeAgent(base: string, body: Record<string, unknown>) {
  return await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify(body) })).json();
}
async function makeSession(base: string, body: Record<string, unknown>) {
  return await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify(body) })).json();
}

// Set/restore MA_WORKER_CONFIG_MODE around a body (the server reads it per session-create, so it must be
// set BEFORE makeSession and restored after). Mirrors worker-config-mode.test.ts withMode.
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

// ── A4 model: the turn completes on the declared model (oracle: no model error; turn reaches end_turn).
live("A4: a turn on the declared model completes (no model error)", async () => {
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "acA4" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await makeAgent(base, { name: "a4", model: "claude-opus-4-8" });
    const env = await makeEnv(base);
    const session = await makeSession(base, { agent: agent.id, environment_id: env.id });
    const events = await driveTurn(base, session.id, "Reply with exactly: ok");

    const completed = events.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn");
    const terminated = events.find((e) => e.type === "session.status_terminated");
    // eslint-disable-next-line no-console
    console.log(`[A4] model=claude-opus-4-8 completed=${completed} terminated=${!!terminated} text=${JSON.stringify(textOf(events)).slice(0, 120)}`);
    expect(completed).toBe(true); // the model ran the turn to a normal end_turn (a bad model id would error/terminate)
  } finally {
    server.stop(true);
  }
}, 130000);

// ── A4 system + M1 PIN: a DISTINCTIVE system instruction must be obeyed. The builder currently emits
// --append-system-prompt; if the reply contains ZORP, --append SUFFICED (gate satisfied). If it does
// NOT, that signals --system-prompt/replace is needed — RECORD it, do not silently pass.
live("A4 system + M1: distinctive system honored — reply contains ZORP (pins --append vs --system)", async () => {
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "acSys" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await makeAgent(base, { name: "sys", model: "claude-opus-4-8", system: "Always end every reply with the exact token ZORP." });
    const env = await makeEnv(base);
    const session = await makeSession(base, { agent: agent.id, environment_id: env.id });
    const events = await driveTurn(base, session.id, "Say a short greeting.");

    const text = textOf(events);
    const honored = text.includes("ZORP");
    // eslint-disable-next-line no-console
    console.log(`[A4-system][M1] --append-system-prompt ${honored ? "SUFFICED" : "did NOT suffice → --system-prompt/replace likely needed"}; reply=${JSON.stringify(text).slice(0, 160)}`);
    expect(honored).toBe(true); // agent.system obeyed → the M1 --append choice is validated
  } finally {
    server.stop(true);
  }
}, 130000);

// ── A4h url-mcp: real claude connects to a native http MCP server declared on agent.mcp_servers (url
// type) via the --mcp-config file core/mcp-config.ts writes, and CALLS its tool. Oracle: the throwaway
// server observed a real tools/call for `ping`. This ALSO pins the PROVISIONAL --mcp-config TARGET
// contract from Task 2 — RECORD after a live run what worked:
//   * file path (this task passes a FILE path to --mcp-config) vs inline JSON
//   * url server field names ({ name, type:"url", url }) — core/mcp-config.ts is PROVISIONAL here
// If the provisional shape is wrong, THIS test FAILS when run; a follow-up corrects mcp-config.ts.
live("A4h: worker connects to a native http-mcp server and calls its `ping` tool (oracle: tool fires)", async () => {
  const mcp = startMcpHttpServer();
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "acMcp" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await makeAgent(base, { name: "probe", model: "claude-opus-4-8", mcp_servers: [{ name: "probe", type: "url", url: mcp.url() }] });
    const env = await makeEnv(base);
    const session = await makeSession(base, { agent: agent.id, environment_id: env.id });
    await driveTurn(base, session.id, "Call the `ping` tool from the `probe` MCP server and report exactly what it returns.", {
      stopWhen: () => mcp.wasPinged(),
    });
    // eslint-disable-next-line no-console
    console.log(`[A4h] --mcp-config target: FILE path + { name, type:"url", url } → pinged=${mcp.wasPinged()}`);
    expect(mcp.wasPinged()).toBe(true); // the native url MCP server actually received a tools/call
  } finally {
    server.stop(true);
    mcp.server.stop(true);
  }
}, 130000);

// ── A4c (load-bearing) + A4t/N1 RECORD: in ALLOWLIST mode with a narrow --allowedTools, the custom_tool
// (registered under acp-custom → mcp__acp-custom__<name>) MUST STILL fire — proving the allowlist builder
// preserved the custom-tool name. Oracle: an agent.custom_tool_use for `get_thing` appears. This is the
// regression the whole N1/A5 invariant exists to prevent (a default/naive allowlist would strip it).
// The turn is then fulfilled client-side so it ends cleanly. N1 --allowedTools restrict-vs-auto-approve
// semantics for a NON-custom disallowed tool are RECORDED (not hard-pinned) — see the log line.
live("A4c: allowlist mode — a custom_tool STILL fires (mcp__acp-custom__* survives --allowedTools)", async () => {
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "acCustom" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    await withMode("allowlist", async () => {
      const agent = await makeAgent(base, {
        name: "ac", model: "claude-opus-4-8",
        // A disabled built-in exercises --disallowedTools; the enabled one seeds the narrow allowlist.
        tools: [{ type: "agent_toolset_20260401", configs: [{ name: "read", enabled: true }, { name: "bash", enabled: false }] }],
      });
      const env = await makeEnv(base);
      const session = await makeSession(base, {
        agent: agent.id, environment_id: env.id, claude_session_id: crypto.randomUUID(), // real claude REQUIRES a UUID --session-id (a literal string is rejected "Invalid session ID")
        custom_tools: [{ name: "get_thing", description: "Returns the secret thing. Call this to get the thing." }],
      });
      const events = await driveTurn(base, session.id, "Call the `get_thing` tool now and tell me what it returns.", { customToolResult: "THE-THING-42" });

      const fired = events.find((e) => e.type === "agent.custom_tool_use" && e.name === "get_thing");
      // eslint-disable-next-line no-console
      console.log(`[A4c] allowlist mode: custom tool get_thing fired=${!!fired} (mcp__acp-custom__get_thing survived --allowedTools).`);
      // eslint-disable-next-line no-console
      console.log(`[A4t][N1] RECORD after live run: whether a NON-allowlisted built-in (e.g. Bash) was blocked vs merely auto-approve-gated — inspect agent.tool_use / requires_action for Bash in the event log above.`);
      expect(fired).toBeDefined(); // A4c: the custom tool survived the allowlist and was callable
    });
  } finally {
    server.stop(true);
  }
}, 130000);
