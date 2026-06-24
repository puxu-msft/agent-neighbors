import { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { Agent, Stream } from "@agentclientprotocol/sdk";
import { createNoopAgent } from "./agent.ts";

export interface AgentService {
  connection: AgentSideConnection;
  agent: Agent;
}

/**
 * Wire an {@link Agent} onto an ACP {@link Stream}. Transport-agnostic: the
 * production entrypoint passes a stdio stream, tests pass an in-memory stream.
 * This is the seam the forked mapping core grows into (Stage 1 swaps the
 * `makeAgent` factory for the reducer-backed agent).
 */
export function serve(stream: Stream, makeAgent: () => Agent = createNoopAgent): AgentService {
  // The toAgent callback fires synchronously during AgentSideConnection
  // construction, so `agent` is assigned before this function returns (the `!`
  // is honest given that contract).
  let agent!: Agent;
  const connection = new AgentSideConnection((_conn) => {
    agent = makeAgent();
    return agent;
  }, stream);
  return { connection, agent };
}
