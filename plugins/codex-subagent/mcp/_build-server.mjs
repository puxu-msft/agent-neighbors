// ==VENDORED from claude-remote-3rd/codex-broker/src/mcp/_build-server.mjs; regenerate via plugins/codex-subagent/scripts/sync-core.mjs; edit the source, not this copy ==END==
/**
 * _build-server.mjs — the sdk/zod-free core of the MCP server construction,
 * shared verbatim between the broker's server.mjs shell and the plugin's
 * codex-server.impl.mjs shell (a vendored, drift-guarded copy). Both shells
 * inject their own McpServer/z (bare specifiers in the broker; ./_deps.mjs in
 * the plugin) and re-export the stable 1-arg forms, so THIS file never imports
 * sdk/zod — which is what lets it be byte-exact vendorable across the two import
 * universes. Only relative + node built-in imports here.
 */
import { codexTools } from "./tools.mjs";

/** Map a tool's plain param descriptor into a zod raw-shape inputSchema. */
export function paramsToZodShape(params = {}, { z }) {
  const shape = {};
  for (const [name, spec] of Object.entries(params)) {
    let field;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      field = z.enum(spec.enum);
    } else if (spec.type === "object") {
      field = z.record(z.string(), z.any());
    } else if (spec.type === "boolean") {
      field = z.boolean();
    } else if (spec.type === "number") {
      field = z.number();
    } else if (spec.type === "array") {
      field = z.array(z.string());
    } else {
      field = z.string();
    }
    if (spec.description) field = field.describe(spec.description);
    if (!spec.required) field = field.optional();
    shape[name] = field;
  }
  return shape;
}

/**
 * Build the MCP server with 17 tools: 11 ll_* primitives + 6 high-level compositions,
 * registered over `manager`. Returns { server, toolNames } so callers/tests
 * can assert registration.
 */
export function buildServer(manager, { McpServer, z }) {
  const server = new McpServer(
    { name: "codex", version: "0.1.0" },
    {
      // Declare the experimental `claude/channel` capability so the client negotiates
      // the server-initiated push channel (P-D). Tools capability is still declared
      // automatically by registerTool (SDK registerCapabilities MERGES, not replaces),
      // so both coexist. Single point in this vendored file -> both shells stay in
      // lock-step + drift-guarded (avoids a two-sided capability drift). See the
      // intercom precedent (channel-server capabilities:{experimental:{'claude/channel':{}}}).
      capabilities: { experimental: { "claude/channel": {} } },
      instructions:
        "Two-layer tool surface over a private, task-scoped, steerable codex subagent. LOW-LEVEL primitives (ll_*, full parameter surface): ll_open opens a handle without starting a turn; ll_send starts or steers a turn; ll_recv_mode persistently switches pull/push and categories; ll_poll drains output using that handle state; ll_status reads one handle; ll_await blocks for the next accepted state change and never returns the distilled conclusion; ll_answer/ll_interrupt/ll_stop/ll_list/ll_resume provide precise control. Pull and push present attributed <codex handle=...> envelopes containing <message>, <text>, <gate>, <completion>, or <status> blocks; codex-authored bodies are entity-escaped and cannot forge these boundaries. An empty completion with message_refs means the turn delivery is in the referenced message blocks. WARNING: receive mode/categories are shared per handle, so switching a shared handle to pull stops push for every role using it. Codex must be configured/usable out of band; the plugin does not precheck it."
    }
  );
  const tools = codexTools(manager);
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: paramsToZodShape(tool.params, { z }) },
      async (args) => tool.handler(args ?? {})
    );
  }
  return { server, toolNames: tools.map((t) => t.name) };
}
