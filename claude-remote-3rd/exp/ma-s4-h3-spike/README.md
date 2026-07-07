# H3 transport feasibility spike — conclusion / H3 传输可行性 spike 结论

**Date:** 2026-07-07 · **For:** S4 (ma-api HTTP MCP face), spec [`../../docs/specs/2026-07-05-ma-native-http-mcp-face.md`](../../docs/specs/2026-07-05-ma-native-http-mcp-face.md) §5 (H3), acceptance A6t · **Status:** ✅ SETTLED — option (a) proven.

## Question / 问题

The S4 spec flagged H3 as a **plan-time feasibility spike, do NOT assume**: ma-api serves via a Bun `fetch`-handler (`main.ts:64` `Bun.serve({fetch: app.fetch})`), whereas `@modelcontextprotocol/sdk`'s canonical `StreamableHTTPServerTransport` is built around Node `http.IncomingMessage`/`ServerResponse` — not a drop-in. Which of (a) a Bun `Request`/`Response` ↔ sdk-transport adapter, (b) a hand-rolled Streamable-HTTP JSON-RPC handler, or (c) a Node-compat shim actually completes an `initialize` + `tools/list` + `tools/call` handshake from an **independent** MCP client against the Bun-hosted `/mcp`?

## Finding / 结论

**Option (a) — and it is near-zero-friction.** The sdk (v1.29.0, already resolvable from the neighbors-root hoisted `node_modules`) ships **`WebStandardStreamableHTTPServerTransport`** (`@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js`), a transport built on Web Standard `Request`/`Response`/`ReadableStream`. Its own doc-comment names **Bun** and gives the exact shape ma-api needs:

```js
// Cloudflare Workers / Bun usage
async fetch(request: Request): Promise<Response> {
  return transport.handleRequest(request);   // Request -> Response, no Node http.*
}
```

`handleRequest(req: Request): Promise<Response>` is a direct fit for a `/mcp` branch inside ma-api's existing Bun `fetch` handler. No hand-rolled JSON-RPC framing (b), no Node-compat shim (c).

## Proof (this spike) / 证据

[`spike.mjs`](./spike.mjs) is $0 (a trivial `echo` tool, **no real claude, no billing**). It mirrors production topology: **stateful multi-session** (a `sessionIdGenerator` mints a per-connection MCP session id; a `Map<mcpSessionId, transport>` routes subsequent requests by the `mcp-session-id` header) — exactly what S4's inverted topology needs for per-client session scoping (A6a/A6q). An **independent** sdk `Client` + `StreamableHTTPClientTransport` (the oracle, NOT ma-api's own caller) drove it. Run:

```
cd managed-agents-api && bun ../exp/ma-s4-h3-spike/spike.mjs
```

Result — **A6t SPIKE: PASS**:

- ✅ `initialize` handshake completes over Bun.
- ✅ server minted an `mcp-session-id` (stateful mode works).
- ✅ `tools/list` returns the registered tool.
- ✅ `tools/call` round-trips the argument.

Resolution note: the sdk + `zod` resolve by natural node_modules walk-up to `/home/xp/src/neighbors/node_modules` **without** `NODE_PATH` or an ensure-deps shim (matching the codex-broker precedent). **Plan action:** declare `@modelcontextprotocol/sdk` + `zod` explicitly in `managed-agents-api/package.json` for honest dependency provenance (today they resolve only transitively via a sibling's declaration + hoisting — works in-tree but is fragile).

## Consequences for the plan / 对 plan 的影响

- Transport plumbing is **NOT** the risk it was feared to be; the S4 plan commits to option (a) (`WebStandardStreamableHTTPServerTransport`, stateful, co-mounted at `/mcp` in `routes/server.ts` `route()`).
- Auth (A6a) and the spawn quota (A6q) are enforced in the `/mcp` branch **before** handing the request to `transport.handleRequest`, and per-`mcp-session-id` scoping is available because stateful mode gives each client a stable session id.
- A worker calling back speaks the same Streamable-HTTP wire (billed-probe fact #6: `--mcp-config` `{type:"http",url}` is confirmed), so the S5 callback consumer is transport-compatible.
