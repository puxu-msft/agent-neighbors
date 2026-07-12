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
 * Build the MCP server with the 11 tools (9 ll_* primitives + spawn + await)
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
        "Two-layer tool surface over a private, task-scoped, steerable codex subagent. LOW-LEVEL primitives (ll_*, full parameter surface, raw event access): ll_start opens a worker (identity via base_instructions/personality/permissions/sandbox; also accepts ingest_categories/push_categories/reap_mode), ll_send starts a turn or STEERS one mid-flight, ll_poll drains output/gates/token-pressure (optionally filtered by `categories`), ll_answer answers an approval or user-input gate, ll_interrupt cancels a turn, ll_stop ends the thread, ll_list enumerates open handles, ll_resume reattaches a persisted thread (by thread_id or a durable label) across restarts/sessions. HIGH-LEVEL bare-named tools (trimmed params, no categories — for the common async-delegation flow): spawn asynchronously delegates a codex turn and returns a handle immediately (never blocks); await blocks up to attach_timeout_ms to collect a handle's distilled final result (TaskOutput-equivalent), for any in-flight turn (not just spawn). Three delegation faces: inline direct-drive (you steer every turn via ll_send/ll_poll), a context-isolating codex-driver subagent, or spawn + await. Inline, codex's output is pushed to you in real time over the claude/channel (a reliable primary channel; push_filter default `tagged` pushes only ⟦to-claude⟧-tagged messages, `all` pushes every message, `gated-only` none) — but keep draining lifecycle/backlog with ll_poll (untagged output only buffers; the buffer drops oldest on overflow; use `categories` on ll_poll to scope a deep-dive). Codex must be configured/usable out of band (login or a working model_provider); the plugin does not check it."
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
