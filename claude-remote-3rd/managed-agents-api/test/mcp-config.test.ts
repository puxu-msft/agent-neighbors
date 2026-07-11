import { test, expect } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildMcpConfig } from "../core/mcp-config";

// Independent oracle: given a built config, look up the entry claude would see for
// a server `name` (the { mcpServers: { <name>: {...} } } envelope). Kept separate
// from the builder so we assert the mapped SHAPE, not a byte-pinned literal.
function entryFor(json: unknown, name: string): Record<string, unknown> | undefined {
  const servers = (json as { mcpServers?: Record<string, Record<string, unknown>> })?.mcpServers;
  return servers?.[name];
}

test("empty / absent mcp_servers => null (no file, no flag)", () => {
  expect(buildMcpConfig([])).toBeNull();
  // Defensive: a non-array is treated as absent, not a crash.
  expect(buildMcpConfig(undefined as unknown as unknown[])).toBeNull();
});

test("SDK url server maps to a url-shaped native entry under its name", () => {
  const built = buildMcpConfig([{ name: "docs", type: "url", url: "https://mcp.example.com/sse" }]);
  expect(built).not.toBeNull();
  const entry = entryFor(built!.json, "docs");
  expect(entry).toBeDefined();
  // The url is carried through verbatim (field-name shape is PROVISIONAL/gate-pending;
  // the CCM_LIVE probe pins it — here we only assert the url survives under the name).
  expect(Object.values(entry!)).toContain("https://mcp.example.com/sse");
});

test("non-SDK stdio ext maps command (+ args) through under its name", () => {
  const built = buildMcpConfig([{ name: "local", type: "stdio", command: "node", args: ["server.js", "--flag"] }]);
  expect(built).not.toBeNull();
  const entry = entryFor(built!.json, "local");
  expect(entry).toBeDefined();
  expect(entry!.command).toBe("node");
  expect(entry!.args).toEqual(["server.js", "--flag"]);
});

test("stdio without args omits args (no empty array invented)", () => {
  const built = buildMcpConfig([{ name: "bare", type: "stdio", command: "./run" }]);
  const entry = entryFor(built!.json, "bare");
  expect(entry!.command).toBe("./run");
  expect(entry!).not.toHaveProperty("args");
});

test("mixed url + stdio both land under their own names", () => {
  const built = buildMcpConfig([
    { name: "u", type: "url", url: "https://u.example" },
    { name: "s", type: "stdio", command: "cmd" },
  ]);
  expect(entryFor(built!.json, "u")).toBeDefined();
  expect(entryFor(built!.json, "s")).toBeDefined();
});

test("unknown / malformed elements are ignored, not fatal; all-unknown => null", () => {
  // A response may now carry non-SDK shapes; the bridge must not crash on them.
  expect(buildMcpConfig([{ foo: "bar" }, 42, null, { name: "x", type: "mystery" }])).toBeNull();
  // A valid element alongside junk still produces just the valid one.
  const built = buildMcpConfig([{ nope: 1 }, { name: "ok", type: "url", url: "https://ok" }]);
  expect(entryFor(built!.json, "ok")).toBeDefined();
});

test("toFile writes a per-session temp file containing the JSON, and paths are unique", () => {
  const built = buildMcpConfig([{ name: "docs", type: "url", url: "https://mcp.example" }])!;
  const p1 = built.toFile(tmpdir());
  const p2 = built.toFile(tmpdir());
  expect(p1).not.toBe(p2); // per-session unique paths
  try {
    const parsed = JSON.parse(readFileSync(p1, "utf8"));
    expect(entryFor(parsed, "docs")).toBeDefined();
  } finally {
    rmSync(p1, { force: true });
    rmSync(p2, { force: true });
  }
});

// --- S5 P2: callbackCapable merges the `ma-peers` entry (literal ${VAR}) + is never-null (F3) ----------

test("callbackCapable merges the ma-peers http entry with the LITERAL ${VAR} strings", () => {
  const built = buildMcpConfig([], true);
  expect(built).not.toBeNull(); // never null for a callback peer, even with NO own servers
  const entry = entryFor(built!.json, "ma-peers");
  expect(entry).toBeDefined();
  expect(entry!.type).toBe("http");
  // Literal placeholders — claude interpolates them from the child env (NOT resolved here).
  expect(entry!.url).toBe("${MA_MCP_URL}/mcp");
  // Transparent-id: the NON-SECRET X-MA-Peer-Session identity header (the worker's own ma id), no Authorization.
  expect(entry!.headers).toEqual({ "X-MA-Peer-Session": "${MA_MCP_SESSION}" });
  expect((entry!.headers as Record<string, string>).Authorization).toBeUndefined();
});

test("callbackCapable MERGES ma-peers alongside the agent's own servers (both present)", () => {
  const built = buildMcpConfig([{ name: "docs", type: "url", url: "https://mcp.example" }], true);
  expect(entryFor(built!.json, "docs")).toBeDefined(); // the agent's own server survives
  expect(entryFor(built!.json, "ma-peers")).toBeDefined(); // + the callback server
});

test("F3: a NON-callback peer gets NO ma-peers entry and NO dangling ${VAR} — own servers only", () => {
  // With own servers → only those (no ma-peers).
  const own = buildMcpConfig([{ name: "docs", type: "url", url: "https://mcp.example" }], false);
  expect(entryFor(own!.json, "ma-peers")).toBeUndefined();
  expect(entryFor(own!.json, "docs")).toBeDefined();
  // With NO own servers → null (unchanged; no file, no flag, no ${VAR} anywhere).
  expect(buildMcpConfig([], false)).toBeNull();
  expect(buildMcpConfig([])).toBeNull(); // default param is non-callback
  // The serialized config carries no unexpanded placeholder — a worker's own servers parse cleanly.
  expect(JSON.stringify(own!.json)).not.toContain("${MA_MCP");
});
