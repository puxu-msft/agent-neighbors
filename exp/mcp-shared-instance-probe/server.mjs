// mcp-shared-instance-probe — a $0 stdio MCP server that answers ONE question:
// does a Task-spawned subagent share the SAME session-lived MCP server process
// (hence the same in-memory Map) as the main conversation? That is the review §5
// platform premise the codex-driver context-isolation face hinges on (a persistent
// handleId->handle Map living in ONE per-session server process).
//
// Mechanism: on startup this process mints a random instanceId + records its pid,
// and holds an in-memory Map. Three tools expose that identity/state:
//   - probe_whoami         -> { instanceId, pid, startedAt, uptimeMs, storeSize }
//   - probe_set {key,value} -> writes the Map, returns the new size
//   - probe_get {key}       -> reads the Map, returns { found, value }
// If the main session and a subagent see the SAME instanceId+pid AND a value one
// wrote is visible to the other, the server instance (and its Map) is shared ->
// §5 is viable. Different instanceId/pid or an invisible write -> separate servers
// per subagent -> cross-dispatch handle continuity breaks -> §5 needs redesign.
//
// Every startup also appends an {instanceId,pid,startedAt} line to instances.log
// next to this file, so the raw count of spawned server processes is externally
// auditable regardless of what the tools report.
//
// Deps (@modelcontextprotocol/sdk, zod) resolve UP the tree to the repo-root
// node_modules from this file's location — no install, no cwd dependency.
import process from "node:process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const HERE = dirname(fileURLToPath(import.meta.url));
const INSTANCE_ID = randomUUID();
const PID = process.pid;
const STARTED_AT = new Date().toISOString();

// In-memory state — the whole point. If this Map's writes cross the main<->subagent
// boundary, the process is shared.
const store = new Map();

// External audit trail: one line per spawned server process.
try {
  appendFileSync(join(HERE, "instances.log"), JSON.stringify({ instanceId: INSTANCE_ID, pid: PID, startedAt: STARTED_AT }) + "\n");
} catch {
  /* best-effort — the tools are the primary evidence */
}

function text(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

const server = new McpServer(
  { name: "shared-instance-probe", version: "0.1.0" },
  { instructions: "A probe for whether a subagent shares the session's MCP server process. Call probe_whoami for this process's identity; probe_set/probe_get to test in-memory Map continuity." }
);

server.registerTool(
  "probe_whoami",
  { description: "Report THIS MCP server process's identity: instanceId (per-process random), pid, startedAt, uptimeMs, and current in-memory store size.", inputSchema: {} },
  async () => text({ instanceId: INSTANCE_ID, pid: PID, startedAt: STARTED_AT, uptimeMs: Math.round(process.uptime() * 1000), storeSize: store.size })
);

server.registerTool(
  "probe_set",
  { description: "Write a key/value into this process's in-memory Map. Returns the writer's instanceId/pid and the new store size.", inputSchema: { key: z.string(), value: z.string() } },
  async ({ key, value }) => {
    store.set(key, value);
    return text({ ok: true, wroteBy: { instanceId: INSTANCE_ID, pid: PID }, key, storeSize: store.size });
  }
);

server.registerTool(
  "probe_get",
  { description: "Read a key from this process's in-memory Map. Returns { found, value } plus this reader's instanceId/pid so you can compare with the writer.", inputSchema: { key: z.string() } },
  async ({ key }) => {
    const found = store.has(key);
    return text({ readBy: { instanceId: INSTANCE_ID, pid: PID }, key, found, value: found ? store.get(key) : null });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
