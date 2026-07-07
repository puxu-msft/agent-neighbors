export type ModelConfig = { id: string; speed?: "standard" | "fast" };

export type AgentObj = {
  type: "agent";
  id: string;
  name: string;
  model: ModelConfig;
  version: number;
  description: string | null;
  system: string | null;
  tools: unknown[];
  skills: unknown[];
  mcp_servers: unknown[];
  metadata: Record<string, unknown>;
  multiagent: unknown | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type EnvObj = {
  type: "environment";
  id: string;
  name: string;
  config: unknown;
  description: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

/** Narrowed shape of an environment's `config` (EnvObj.config stays `unknown`; callers cast to this).
 *  `permission_mode`/`add_dirs` feed the native --permission-mode/--add-dir flags; `config_dir` is the
 *  operator-supplied persistent CLAUDE_CONFIG_DIR override (isolated/allowlist modes — see WorkerConfigMode). */
export type EnvConfig = {
  type?: string;
  cwd?: string;
  spawn_mode?: "same-dir" | "worktree";
  permission_mode?: string;
  add_dirs?: string[];
  config_dir?: string;
};

/** The worker restriction mode (MA_WORKER_CONFIG_MODE). `inherit` (default): worker uses the server's
 *  ~/.claude, emits NO --allowedTools/--strict-mcp-config (strips nothing — the N1/A5 invariant).
 *  `isolated`: a persistent per-session CLAUDE_CONFIG_DIR, still no allowlist narrowing. `allowlist`:
 *  isolated dir + --strict-mcp-config + an explicit --allowedTools (enabled tools + custom-tool names). */
export type WorkerConfigMode = "inherit" | "isolated" | "allowlist";

export type SessionStatus = "running" | "idle" | "rescheduling" | "terminated";

/** Resolved snapshot of an agent embedded in a session (SDK BetaManagedAgentsSessionAgent). */
export type SessionAgentSnapshot = {
  type: "agent";
  id: string;
  name: string;
  model: ModelConfig;
  version: number;
  description: string | null;
  system: string | null;
  tools: unknown[];
  skills: unknown[];
  mcp_servers: unknown[];
  multiagent: unknown | null;
};

export type SessionObj = {
  type: "session";
  id: string;
  title: string | null;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  environment_id: string;
  agent: SessionAgentSnapshot;
  resources: unknown[];
  outcome_evaluations: unknown[];
  stats: Record<string, unknown>;
  usage: Record<string, unknown>;
  vault_ids: unknown[];
  metadata: Record<string, unknown>;
};

/** Discriminated result of the shared session-create engine fn (`createSessionInternal`).
 *  `POST /v1/sessions` re-wraps it into the same HTTP envelopes it produced inline before
 *  (ok → Response.json(session); !ok → ERR(status, type, message)); `spawn_peer` surfaces the
 *  same result as MCP text. Keeps the create logic in ONE place with NO transport dependency. */
export type CreateSessionResult =
  | { ok: true; session: SessionObj }
  | { ok: false; status: number; type: string; message: string };

/** An MA event after the server stamps id + processed_at. */
export type MaEvent = { id: string; type: string; processed_at: string | null } & Record<string, unknown>;

/** An MA event before stamping (what translate.ts returns). */
export type PartialMaEvent = { type: string } & Record<string, unknown>;

/** One parsed claude stream-json line. */
export type ClaudeLine = { type: string } & Record<string, any>;

/** Inbound event the client POSTs to /events. */
export type InboundEvent = { type: string; content?: unknown } & Record<string, unknown>;
