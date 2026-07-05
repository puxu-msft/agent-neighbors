import { test, expect } from "bun:test";
import { buildServer } from "../routes/server";
import { DEFAULT_ARGV } from "../core/argv";

// Gated exactly like test/argv.live.test.ts / test/live.smoke.test.ts: SKIPS unless
// CCM_LIVE=1 so a plain `bun test` never spawns real claude or bills the API. The
// controller runs the billed probe separately. This test PARSES and SKIPS cleanly by
// default (0 fail); do NOT run it in this task.
const live = process.env.CCM_LIVE === "1" ? test : test.skip;

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };

// A throwaway MCP-over-HTTP server exposing ONE tool `ping` -> "pong". The ORACLE is the
// tool actually FIRING (pinged flips true on a real tools/call for `ping`), NOT ma-api
// echoing the config. Hand-rolled JSON-RPC over HTTP (streamable-http transport, JSON
// replies) so we do not add @modelcontextprotocol/sdk as a dependency.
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
      if (method === "notifications/initialized" || (typeof method === "string" && method.startsWith("notifications/"))) {
        return new Response(null, { status: 202 }); // notifications carry no id and expect no result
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

// A4h / Q5 — real claude connects to a native http MCP server declared in agent.mcp_servers
// (via the --mcp-config file this task's core/mcp-config.ts writes) and CALLS its tool. When
// run under CCM_LIVE this PINS the real --mcp-config TARGET contract:
//   RECORD in this comment after a live run what actually worked:
//     * inline JSON vs file path                       -> (this task passes a FILE path)
//     * url server field names ({ type:"http", url }?) -> core/mcp-config.ts is PROVISIONAL here
//   If the provisional shape in core/mcp-config.ts is wrong, this probe FAILS when run —
//   that is expected; a later run corrects core/mcp-config.ts to the observed shape.
live("A4h: worker connects to a native http-mcp server and calls its `ping` tool (oracle: the tool fires)", async () => {
  const mcp = startMcpHttpServer();
  const app = buildServer({ claudeArgv: DEFAULT_ARGV, salt: "mcplive" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    // Agent declares the http MCP server; ma-api writes it into --mcp-config for the worker.
    const agent = await (await fetch(`${base}/v1/agents`, {
      method: "POST", headers: H,
      body: JSON.stringify({
        name: "probe", model: "claude-opus-4-8",
        mcp_servers: [{ name: "probe", type: "url", url: mcp.url() }],
      }),
    })).json();
    const env = await (await fetch(`${base}/v1/environments`, {
      method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }),
    })).json();
    const session = await (await fetch(`${base}/v1/sessions`, {
      method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }),
    })).json();

    // Stream events; auto-approve any tool-permission gate so the tool actually runs.
    const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const events: any[] = [];
    const approved = new Set<string>();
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
          // Auto-approve every requires_action gate so a real permission prompt never wedges the probe.
          if (ev.type === "session.status_idle" && ev.stop_reason?.type === "requires_action") {
            for (const eid of ev.stop_reason.event_ids ?? []) {
              if (approved.has(eid)) continue;
              approved.add(eid);
              void fetch(`${base}/v1/sessions/${session.id}/events`, {
                method: "POST", headers: H,
                body: JSON.stringify({ events: [{ type: "user.tool_confirmation", tool_use_id: eid, result: "allow" }] }),
              });
            }
          }
        }
        if (mcp.wasPinged()) break;
        if (events.some((e) => e.type === "session.status_terminated")) break;
      }
    })();

    await fetch(`${base}/v1/sessions/${session.id}/events`, {
      method: "POST", headers: H,
      body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "Call the `ping` tool from the `probe` MCP server and report exactly what it returns." }] }] }),
    });
    await Promise.race([collect, new Promise((r) => setTimeout(r, 120000))]);
    reader.cancel().catch(() => {});

    // The oracle: the throwaway MCP server observed a real tools/call for `ping`.
    expect(mcp.wasPinged()).toBe(true);
  } finally {
    server.stop(true);
    mcp.server.stop(true);
  }
}, 130000);
