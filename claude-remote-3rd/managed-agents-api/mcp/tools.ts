/**
 * tools.ts — the ma-api MCP tool definitions, kept TRANSPORT-FREE.
 *
 * Each tool is a plain descriptor { name, description, params, handler } where
 * `params` is a plain spec (mcp/server.ts maps it to a zod inputSchema at
 * registration). This keeps the tool logic $0-testable without the MCP SDK: a
 * test can call `maTools(ctx)[i].handler(args, extra)` directly with a fake ctx and
 * assert the MCP `{ content:[{ type:"text", text }] }` result — no transport.
 *
 * Handlers translate engine results into MCP text content and surface failures
 * LOUDLY as text (never hang, never silently swallow — mirrors codex-broker's
 * tools.mjs). P2 adds the lifecycle-creation tools (`create_agent`,
 * `create_environment`) and the headline convenience `spawn_peer` (auto-mint a
 * throwaway agent + environment, then spawn a cloud peer via the shared
 * `createSessionInternal` engine fn). `spawn_peer` also records ownership +
 * reserves a quota slot (P4 enforces the LIMIT; P2 only accounts).
 */
import type { SessionObj, AgentObj, EnvObj, CreateSessionResult } from "../core/types";
import type { Ownership } from "./ownership";
import type { Quota } from "./quota";

// A plain param spec — server.ts's paramsToZodShape maps it to a zod field. `type` covers
// string/number/object/array; an `enum` narrows a string field to a fixed set.
export type ToolParamSpec = {
  type: "string" | "number" | "object" | "array";
  required?: boolean;
  description?: string;
  enum?: string[];
};

export type ToolResult = { content: Array<{ type: "text"; text: string }> };

// Per-call context the transport threads in: the calling connection's mcp-session-id (from the
// SDK's RequestHandlerExtra.sessionId), so `spawn_peer` can record spawn ownership. Optional —
// a $0 direct-call test may omit it, and a stateless call has none.
export type ToolCallCtx = { mcpSessionId?: string };

export type MaTool = {
  name: string;
  description: string;
  params: Record<string, ToolParamSpec>;
  handler: (args?: Record<string, unknown>, callCtx?: ToolCallCtx) => Promise<ToolResult>;
};

// The engine surface the tools need — kept minimal + injectable so tools.ts is $0-testable with a
// fake ctx. `listSessions` applies the status filter + paging engine-side (it owns the store);
// createAgent/createEnvironment/createSession reuse the SAME store/engine paths the /v1 routes use
// (no duplicated writes). `serverCwd` is the spawn_peer default cwd (the server's process.cwd()).
export type MaEngineCtx = {
  listSessions: (query: { status?: string; limit?: number; page?: number }) => SessionObj[];
  createAgent: (body: Record<string, unknown>) => AgentObj;
  createEnvironment: (body: Record<string, unknown>) => EnvObj;
  createSession: (body: Record<string, unknown>) => Promise<CreateSessionResult>;
  serverCwd: string;
};

// The full ctx bound into the tools: the engine surface PLUS the spawn-accounting seams (built by
// buildMcpFace and merged in, since they're transport-scoped, not engine-scoped).
export type MaToolCtx = MaEngineCtx & { ownership: Ownership; quota: Quota };

const STR = (description: string, opts: { required?: boolean; enum?: string[] } = {}): ToolParamSpec => ({
  type: "string",
  required: opts.required ?? false,
  description,
  ...(opts.enum ? { enum: opts.enum } : {}),
});
const NUM = (description: string): ToolParamSpec => ({ type: "number", required: false, description });
const ARR = (description: string): ToolParamSpec => ({ type: "array", required: false, description });
const OBJ = (description: string): ToolParamSpec => ({ type: "object", required: false, description });

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function errMsg(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error);
}

/** Build the tool set bound to an engine + accounting ctx. */
export function maTools(ctx: MaToolCtx): MaTool[] {
  return [
    {
      name: "list_sessions",
      description:
        "List managed-agent sessions on this backend (id, status, agent snapshot, timestamps, …). Optionally filter by status and page through the results. Returns the full session objects as JSON so a client can drive the lifecycle.",
      params: {
        status: STR("Optional status filter: one of running, idle, rescheduling, terminated.", {
          enum: ["running", "idle", "rescheduling", "terminated"],
        }),
        limit: NUM("Max sessions to return (default 100, capped at 1000)."),
        page: NUM("Zero-based page index (default 0)."),
      },
      handler: async (a = {}) => {
        try {
          const status = typeof a.status === "string" ? a.status : undefined;
          const limit = typeof a.limit === "number" ? a.limit : undefined;
          const page = typeof a.page === "number" ? a.page : undefined;
          const data = ctx.listSessions({ status, limit, page });
          // richest-context-flow: hand the client the FULL session objects, not a
          // trimmed projection — it decides what it needs downstream.
          return text(JSON.stringify({ data }, null, 2));
        } catch (error) {
          return text(`[list_sessions failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "create_agent",
      description:
        "Mint a managed-agent 'agent' on this backend (the reusable role definition a session runs: model, system prompt, mcp servers, tools). Returns the created agent object as JSON (its `id` is usable in a subsequent session create). Permissive defaults apply when a field is omitted.",
      params: {
        model: STR("Model id the agent runs (default: the backend's permissive default)."),
        system: STR("System prompt for the agent (--append-system-prompt)."),
        name: STR("Human-readable agent name (default: 'agent')."),
        mcp_servers: ARR("MCP server configs the agent's worker should load."),
        tools: ARR("Tool toolset entries ({ name, enabled }) — enabled/disabled built-ins."),
      },
      handler: async (a = {}) => {
        try {
          const agent = ctx.createAgent(a);
          return text(JSON.stringify({ id: agent.id, agent }, null, 2));
        } catch (error) {
          return text(`[create_agent failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "create_environment",
      description:
        "Mint a managed-agent 'environment' on this backend (where + how a session's worker runs: config.type, cwd, spawn_mode, config_dir). Returns the created environment object as JSON (its `id` is usable in a subsequent session create).",
      params: {
        config: OBJ("Environment config object: { type?, cwd?, spawn_mode?, config_dir?, permission_mode?, … }."),
        name: STR("Human-readable environment name (default: 'environment')."),
      },
      handler: async (a = {}) => {
        try {
          const env = ctx.createEnvironment(a);
          return text(JSON.stringify({ id: env.id, environment: env }, null, 2));
        } catch (error) {
          return text(`[create_environment failed] ${errMsg(error)}`);
        }
      },
    },
    {
      name: "spawn_peer",
      description:
        "Spawn a new cloud peer session in one call: auto-mint a throwaway agent + environment (permissive defaults) and start a cloud worker. Returns the ma `session_id` (JSON) — drive it via the session lifecycle tools/endpoints. Defaults to permission_mode 'bypassPermissions' so the peer runs its tools without wedging on a gate (override explicitly to restrict).",
      params: {
        cwd: STR("Working directory for the peer's worker (default: the server's cwd)."),
        spawn_mode: STR("Worker spawn mode.", { enum: ["same-dir", "worktree"] }),
        model: STR("Model id the peer runs (default: the backend's permissive default)."),
        system_prompt: STR("System prompt for the peer (--append-system-prompt)."),
        mcp_servers: ARR("MCP server configs the peer's worker should load."),
        allowed_tools: ARR("Tool names the peer may use (enabled built-ins)."),
        permission_mode: STR("Permission mode (default: bypassPermissions).", {
          enum: ["default", "acceptEdits", "bypassPermissions", "plan"],
        }),
        config: OBJ("Extra environment config passthrough (merged under cwd/spawn_mode/permission_mode)."),
      },
      handler: async (a = {}, callCtx) => {
        // F4: reserve a quota slot SYNCHRONOUSLY, before any await — so a concurrent spawn can't slip
        // past a future (P4) cap between the check and the mint, and so the accounting can't leak.
        ctx.quota.reserve();
        try {
          // 1) Auto-mint a throwaway PERMISSIVE agent (given fields, else permissive defaults).
          const agentBody: Record<string, unknown> = { name: "mcp-peer" };
          if (typeof a.model === "string") agentBody.model = a.model;
          if (typeof a.system_prompt === "string") agentBody.system = a.system_prompt;
          if (Array.isArray(a.mcp_servers)) agentBody.mcp_servers = a.mcp_servers;
          if (Array.isArray(a.allowed_tools)) agentBody.tools = a.allowed_tools.map((name) => ({ name, enabled: true }));
          const agent = ctx.createAgent(agentBody);

          // 2) Auto-mint a throwaway cloud environment carrying cwd/spawn_mode/config_dir + a permissive
          //    permission_mode (bypassPermissions by default; an explicit permission_mode overrides).
          const extraCfg = (a.config && typeof a.config === "object" ? (a.config as Record<string, unknown>) : {});
          const permission_mode = typeof a.permission_mode === "string" ? a.permission_mode : "bypassPermissions";
          const cwd = (typeof a.cwd === "string" ? a.cwd : undefined) ?? (typeof extraCfg.cwd === "string" ? extraCfg.cwd : undefined) ?? ctx.serverCwd;
          const spawn_mode = (typeof a.spawn_mode === "string" ? a.spawn_mode : undefined) ?? (typeof extraCfg.spawn_mode === "string" ? extraCfg.spawn_mode : undefined);
          const config: Record<string, unknown> = {
            type: "cloud",
            networking: { type: "unrestricted" },
            packages: {},
            ...extraCfg,
            cwd,
            permission_mode,
            ...(spawn_mode ? { spawn_mode } : {}),
          };
          const env = ctx.createEnvironment({ name: "mcp-peer-env", config });

          // 3) Spawn the cloud peer through the SHARED engine fn (same path as POST /v1/sessions).
          const result = await ctx.createSession({ agent: agent.id, environment_id: env.id });
          if (!result.ok) {
            ctx.quota.rollback(); // F4: no slot leak — the reservation never became a session
            return text(`[spawn_peer failed] ${result.status} ${result.type}: ${result.message}`);
          }
          const id = result.session.id;
          // Record ownership BEFORE commit so commit(id) is the LAST mutation in the try — nothing after
          // it can throw into the catch (which would otherwise rollback an already-committed reservation).
          if (callCtx?.mcpSessionId) ctx.ownership.record(id, callCtx.mcpSessionId); // record who spawned it
          ctx.quota.commit(id); // the reservation is now bound to a real session id
          return text(JSON.stringify({ session_id: id, session: result.session }, null, 2));
        } catch (error) {
          ctx.quota.rollback(); // F4: an unexpected throw must also release the reservation
          return text(`[spawn_peer failed] ${errMsg(error)}`);
        }
      },
    },
  ];
}
