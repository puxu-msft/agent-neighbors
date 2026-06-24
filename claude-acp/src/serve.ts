import { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { Agent, Stream } from "@agentclientprotocol/sdk";
import { createAgent } from "./agent.ts";

export interface AgentService {
  connection: AgentSideConnection;
  agent: Agent;
}

/**
 * Wire an {@link Agent} onto an ACP {@link Stream}. Transport-agnostic: the
 * production entrypoint passes a stdio stream, tests pass an in-memory stream.
 * The agent factory receives the client connection (to send session/update and
 * request_permission).
 */
export function serve(
  stream: Stream,
  makeAgent: (connection: AgentSideConnection) => Agent = createAgent,
): AgentService {
  // The toAgent callback fires synchronously during AgentSideConnection
  // construction, so `agent` is assigned before this function returns (the `!`
  // is honest given that contract).
  let agent!: Agent;
  const connection = new AgentSideConnection((conn) => {
    agent = makeAgent(conn);
    return agent;
  }, stream);
  return { connection, agent };
}
