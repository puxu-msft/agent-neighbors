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
 * Build the MCP server with the 10 codex_* tools registered over `manager`.
 * Returns { server, toolNames } so callers/tests can assert registration.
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
        "Drive a private, task-scoped, steerable codex subagent via ten tools: codex_start opens a worker (identity via base_instructions/personality/permissions/sandbox), codex_send starts a turn or STEERS one mid-flight, codex_poll drains output/gates/token-pressure, codex_answer answers an approval or user-input gate, codex_interrupt cancels a turn, codex_stop ends the thread, codex_list enumerates open handles, codex_resume reattaches a persisted thread (by thread_id or a durable label) across restarts/sessions, codex_spawn runs a one-shot blocking delegation and returns codex's final answer, codex_await collects a spawned turn's distilled result. Three delegation faces: inline direct-drive (you steer every turn), a context-isolating codex-driver subagent, or codex_spawn + codex_await. Inline, codex's output is pushed to you in real time over the claude/channel (a reliable primary channel; push_filter default `tagged` pushes only ⟦to-claude⟧-tagged messages, `all` pushes every message, `gated-only` none) — but keep draining lifecycle/backlog with codex_poll (untagged output only buffers; the buffer drops oldest on overflow). Codex must be configured/usable out of band (login or a working model_provider); the plugin does not check it."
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
