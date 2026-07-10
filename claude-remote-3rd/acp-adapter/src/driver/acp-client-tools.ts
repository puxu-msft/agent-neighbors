import type { ClientToolRegistry } from "./client-tools.ts";

/** The agent→client fs methods the adapter calls to fulfill a client fs tool (a subset of ACP's AgentSideConnection). */
export interface FsCapableConnection {
  readTextFile(params: {
    sessionId: string;
    path: string;
    line?: number | null;
    limit?: number | null;
  }): Promise<{ content: string }>;
  writeTextFile(params: { sessionId: string; path: string; content: string }): Promise<unknown>;
}

/** The ACP client's advertised capabilities (the subset we expose as client tools). */
export interface AcpClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
}

/**
 * Populate the client-tool registry from the ACP client's `initialize` capabilities. The client's
 * filesystem (advertised as `clientCapabilities.fs`) is surfaced to the Managed-Agents-hosted agent as
 * custom tools that route back over the ACP connection — so a hosted agent that cannot otherwise reach
 * the editor's files gains read/write through the custom_tool channel. Distinctive tool names
 * (`editor_*`) avoid colliding with the agent's built-in Read/Write. Safe to call on any backend; the
 * local backend simply never consults the registry.
 *
 * SECURITY: the adapter is a router, not a sandbox — it applies NO path validation. A (possibly
 * remote/hosted) agent can request arbitrary absolute paths; the sole boundary is the editor's own
 * `fs/read_text_file` / `fs/write_text_file` implementation, which MUST constrain paths to what the
 * user intends to expose. Only register these tools for clients whose fs implementation you trust.
 */
export function registerAcpClientTools(
  registry: ClientToolRegistry,
  connection: Partial<FsCapableConnection>,
  caps: AcpClientCapabilities | undefined,
): void {
  const fs = caps?.fs;
  if (fs?.readTextFile && typeof connection.readTextFile === "function") {
    registry.register(
      {
        name: "editor_read_file",
        description: "Read a UTF-8 text file from the editor (ACP client) filesystem.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      async (input, ctx) => {
        const res = await connection.readTextFile!({
          sessionId: ctx.sessionId,
          path: String(input.path),
        });
        return { content: [{ type: "text", text: res.content }] };
      },
    );
  }
  if (fs?.writeTextFile && typeof connection.writeTextFile === "function") {
    registry.register(
      {
        name: "editor_write_file",
        description: "Write a UTF-8 text file to the editor (ACP client) filesystem.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
      async (input, ctx) => {
        await connection.writeTextFile!({
          sessionId: ctx.sessionId,
          path: String(input.path),
          content: String(input.content),
        });
        return { content: [{ type: "text", text: `wrote ${String(input.path)}` }] };
      },
    );
  }
}
