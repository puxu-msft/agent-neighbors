/** A content block returned by a client tool (MCP-shaped). */
export interface ClientToolContent { type: string; text?: string; [k: string]: unknown }
export interface ClientToolResult { content: ClientToolContent[]; isError?: boolean }
export interface ClientToolDecl { name: string; description?: string; inputSchema?: unknown }
export type ClientToolHandler = (input: Record<string, unknown>) => Promise<ClientToolResult> | ClientToolResult;

/**
 * A registry of client-implemented (custom) tools the ACP adapter exposes to the agent over the
 * Managed-Agents custom_tool channel. The Managed-Agents driver declares `list()` at session create
 * and runs `execute()` when the agent calls one (agent.custom_tool_use → user.custom_tool_result).
 * The wiring from a concrete editor (e.g. ACP client MCP servers) into this registry is the
 * integration point; the registry itself is transport-agnostic and unit-testable.
 */
export interface ClientToolRegistry {
  register(decl: ClientToolDecl, handler: ClientToolHandler): void;
  list(): ClientToolDecl[];
  has(name: string): boolean;
  execute(name: string, input: Record<string, unknown>): Promise<ClientToolResult>;
}

export function createClientToolRegistry(): ClientToolRegistry {
  const tools = new Map<string, { decl: ClientToolDecl; handler: ClientToolHandler }>();
  return {
    register(decl, handler) { tools.set(decl.name, { decl, handler }); },
    list() { return [...tools.values()].map((t) => t.decl); },
    has(name) { return tools.has(name); },
    async execute(name, input) {
      const t = tools.get(name);
      if (!t) return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
      try {
        return await t.handler(input);
      } catch (e) {
        return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
      }
    },
  };
}
