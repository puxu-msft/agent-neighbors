/** A content block returned by a client tool (MCP-shaped). */
export interface ClientToolContent {
  type: string;
  text?: string;
  [k: string]: unknown;
}
export interface ClientToolResult {
  content: ClientToolContent[];
  isError?: boolean;
}
export interface ClientToolDecl {
  name: string;
  description?: string;
  inputSchema?: unknown;
}
/** Per-execution context — the ACP session the tool call belongs to (fs/terminal requests need it). */
export interface ClientToolContext {
  sessionId: string;
}
export type ClientToolHandler = (
  input: Record<string, unknown>,
  ctx: ClientToolContext,
) => Promise<ClientToolResult> | ClientToolResult;

/**
 * A registry of client-implemented (custom) tools the ACP adapter exposes to the agent over the
 * Managed-Agents custom_tool channel. The Managed-Agents driver declares `list()` at session create
 * and runs `execute()` when the agent calls one (agent.custom_tool_use → user.custom_tool_result).
 * Populated from the ACP client's advertised capabilities (e.g. fs) at the initialize handshake — see
 * `acp-client-tools.ts`. Transport-agnostic and unit-testable.
 */
export interface ClientToolRegistry {
  register(decl: ClientToolDecl, handler: ClientToolHandler): void;
  list(): ClientToolDecl[];
  has(name: string): boolean;
  execute(
    name: string,
    input: Record<string, unknown>,
    ctx: ClientToolContext,
  ): Promise<ClientToolResult>;
}

export function createClientToolRegistry(): ClientToolRegistry {
  const tools = new Map<string, { decl: ClientToolDecl; handler: ClientToolHandler }>();
  return {
    register(decl, handler) {
      tools.set(decl.name, { decl, handler });
    },
    list() {
      return [...tools.values()].map((t) => t.decl);
    },
    has(name) {
      return tools.has(name);
    },
    async execute(name, input, ctx) {
      const t = tools.get(name);
      if (!t) return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
      try {
        return await t.handler(input, ctx);
      } catch (e) {
        return {
          content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        };
      }
    },
  };
}
