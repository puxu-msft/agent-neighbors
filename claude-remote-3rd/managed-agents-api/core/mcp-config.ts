// The mcp_servers -> claude `--mcp-config` bridge. A NEW low-level MCP face, SEPARATE
// from the curated acp-custom control-channel face (cloud-driver/session.ts): here we
// map an agent's declared `mcp_servers` onto claude's native --mcp-config file, so the
// worker connects to them directly. ma-api only WRITES the config file — claude is the
// MCP client — so @modelcontextprotocol/sdk is deliberately NOT a dependency.
//
// The ONLY I/O is `toFile` (the temp-file write); `buildMcpConfig` itself is pure so the
// mapping is unit-testable. buildClaudeArgv stays pure and receives the resolved path.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Two ACCEPTED source shapes inside agent.mcp_servers:
// - SDK url server:        { name, type:'url', url }            (agents.d.ts BetaManagedAgentsMCPServerURLDefinition)
// - non-SDK stdio ext:     { name, type:'stdio', command, args? } (accepted response-wire deviation, S3)
type UrlServer = { name: string; type: "url"; url: string };
type StdioServer = { name: string; type: "stdio"; command: string; args?: unknown[] };
// A permissive view for narrowing an unknown element (the intersection UrlServer &
// StdioServer would collapse `type` to `never`, so spell the optional fields out).
type AnyServer = { name?: unknown; type?: unknown; url?: unknown; command?: unknown; args?: unknown };

export type McpConfigJson = { mcpServers: Record<string, Record<string, unknown>> };

export type BuiltMcpConfig = {
  json: McpConfigJson;
  /** Write the config JSON to a per-session temp file under `dir` and return its path. */
  toFile: (dir: string) => string;
};

// Transparent-id (spec §3.2) — the `ma-peers` callback server entry a CALLBACK-CAPABLE cloud peer gets MERGED
// into its --mcp-config alongside the agent's own `mcp_servers`. The url + identity header are LITERAL `${VAR}`
// strings: claude interpolates them from the CHILD env (MA_MCP_URL / MA_MCP_SESSION injected in session.ts), so
// buildMcpConfig needs no real URL/id — the atomic gate (session.ts injects the env ⟺ this entry is present)
// means a non-callback peer gets NEITHER (no dangling `${VAR}` → its own servers still parse). The identity is
// the NON-SECRET X-MA-Peer-Session header (the worker's own ma id), NOT an Authorization Bearer secret.
export const MA_PEERS_SERVER_NAME = "ma-peers";
const maPeersEntry = (): Record<string, unknown> => ({
  type: "http",
  url: "${MA_MCP_URL}/mcp",
  headers: { "X-MA-Peer-Session": "${MA_MCP_SESSION}" },
});

// Map agent `mcp_servers` to claude's native --mcp-config document. Returns null for
// empty/absent/all-unrecognized input (=> NO file, NO --mcp-config flag). Unknown or
// malformed elements are skipped rather than fatal (a response may now carry non-SDK
// shapes — do not crash on them).
//
// PINNED (billed CCM_LIVE probe, real claude 2.1.191, 2026-07-06): the url MCP path
// works as a FILE path whose JSON is `{ mcpServers: { <name>: { type:"http", url } } }`
// — a worker connected to a throwaway http-MCP server and called its tool (A4h). The
// STDIO target (`{ command, args? }`) is still UNVERIFIED (no billed stdio probe yet);
// it follows the common MCP-stdio convention but a declared stdio server may need
// correcting once pinned. inline-JSON-vs-file: FILE path is confirmed.
//
// S5 P2 (#3): `callbackCapable` MERGES the `ma-peers` callback entry (literal `${VAR}`) into the servers
// map and makes the result NEVER null for a callback-capable peer (so `--mcp-config` is always emitted for
// it, even when the agent declared no `mcp_servers`). A non-callback peer is UNCHANGED (null for empty).
export function buildMcpConfig(mcpServers: unknown[], callbackCapable = false): BuiltMcpConfig | null {
  const servers: Record<string, Record<string, unknown>> = {};
  if (Array.isArray(mcpServers)) {
    for (const raw of mcpServers) {
      if (!raw || typeof raw !== "object") continue;
      const el = raw as AnyServer;
      if (typeof el.name !== "string" || !el.name) continue;
      if (el.type === "url" && typeof el.url === "string") {
        // PINNED (A4h billed probe): a url MCP server as an http-transport entry.
        servers[el.name] = { type: "http", url: el.url };
      } else if (el.type === "stdio" && typeof el.command === "string") {
        // PROVISIONAL (no billed stdio probe yet): a stdio MCP server as { command, args? }.
        const entry: Record<string, unknown> = { command: el.command };
        if (Array.isArray(el.args)) entry.args = el.args;
        servers[el.name] = entry;
      }
      // any other type (unknown ext) is ignored — bridge must not crash on it
    }
  }
  // S5 P2 (F3): the ATOMIC gate — a callback-capable cloud peer ALWAYS gets the `ma-peers` entry (merged
  // alongside its own servers), so the config is never null for it. session.ts injects the matching env.
  // `ma-peers` is a RESERVED server name: this assignment runs AFTER the agent's own servers, so it
  // INTENTIONALLY OVERWRITES any agent-declared server of the same name — a deliberate security choice so
  // an agent can never shadow/hijack the trusted callback server by declaring its own `ma-peers`.
  if (callbackCapable) servers[MA_PEERS_SERVER_NAME] = maPeersEntry();
  if (Object.keys(servers).length === 0) return null;
  const json: McpConfigJson = { mcpServers: servers };
  return {
    json,
    toFile(dir: string): string {
      // Per-session unique filename so concurrent sessions never collide; the CALLER
      // decides `dir` (store dataDir or os.tmpdir). Cleanup is the caller's job (the
      // Session unlinks it on teardown).
      const path = join(dir, `ma-mcp-${crypto.randomUUID()}.json`);
      writeFileSync(path, JSON.stringify(json));
      return path;
    },
  };
}
