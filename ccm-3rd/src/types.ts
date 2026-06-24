export type AgentObj = {
  type: "agent";
  id: string;
  name: string;
  model: string;
  system?: string;
  tools?: unknown[];
  version: string;
  created_at: string;
};

export type EnvObj = {
  type: "environment";
  id: string;
  name?: string;
  config: { type: "cloud" };
  created_at: string;
};

export type SessionStatus = "running" | "idle" | "rescheduling" | "terminated";

export type SessionObj = {
  type: "session";
  id: string;
  title?: string;
  status: SessionStatus;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  environment_id: string;
  agent: unknown;
  resources: unknown[];
  metadata: Record<string, unknown>;
};

/** An MA event after the server stamps id + processed_at. */
export type MaEvent = { id: string; type: string; processed_at: string | null } & Record<string, unknown>;

/** An MA event before stamping (what translate.ts returns). */
export type PartialMaEvent = { type: string } & Record<string, unknown>;

/** One parsed claude stream-json line. */
export type ClaudeLine = { type: string } & Record<string, any>;

/** Inbound event the client POSTs to /events. */
export type InboundEvent = { type: string; content?: unknown } & Record<string, unknown>;
