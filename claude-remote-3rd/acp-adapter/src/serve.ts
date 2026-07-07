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
 * request_permission). When the connection closes, `agent.dispose()` tears down
 * every live session (aborts subprocesses, ends inputs) — REQUIRED for a
 * multi-connection server; harmless for stdio's one-connection-per-process.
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
  // Release the connection's sessions when it closes.
  void disposeOnClose(connection, () => agent);
  return { connection, agent };
}

/** Await the connection's close, then dispose the agent's sessions. Best-effort:
 *  a teardown failure is logged (to stderr — never the ACP wire) and swallowed so
 *  it can't crash the process or surface as an unhandled rejection. */
async function disposeOnClose(connection: AgentSideConnection, getAgent: () => Agent): Promise<void> {
  try {
    await connection.closed;
    await (getAgent() as { dispose?: () => Promise<void> }).dispose?.();
  } catch (err) {
    console.error("[claude-acp] session teardown on connection close failed:", err);
  }
}
