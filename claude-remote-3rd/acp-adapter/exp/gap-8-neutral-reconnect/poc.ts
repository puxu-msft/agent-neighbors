// POC — gap-8 neutral-client reconnect under `loadSession: true`.
//
// The deferred question (adversarial-review): now that we advertise
// `agentCapabilities.loadSession: true`, could a NEUTRAL client be harmed on
// reconnect — does it get forced into a session/load it can't handle? Decide
// accept-vs-guard from evidence, not a guess.
//
// Key ACP fact this POC demonstrates: `session/load` is CLIENT-INITIATED. The agent
// never pushes it; a client calls it ONLY if it chooses to (a session-aware client
// reconnecting to a persisted id). A neutral client that doesn't track sessions
// simply never calls it. So advertising the capability is a pure OFFER — there is
// nothing to "guard". The only obligation is that our handler behaves correctly WHEN
// a client does call it, which we demonstrate end-to-end over a real ACP connection.
//
// This runs IN-PROCESS with a fake SDK (no live `claude`):
//   Scenario A — a neutral client (initialize + newSession only, never calls load):
//     receives ZERO session/update notifications → completely unaffected.
//   Scenario B — a reconnecting client that DOES call session/load:
//     receives the replayed transcript (user_message_chunk + assistant frames).
//
// Run (from claude-remote-3rd/acp-adapter/):  bun exp/gap-8-neutral-reconnect/poc.ts

import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import type { Client, SessionNotification, Stream } from "@agentclientprotocol/sdk";
import { serve } from "../../src/serve.ts";
import { createAgent } from "../../src/agent.ts";
import type { AgentSdk } from "../../src/session.ts";

function linkedStreams(): { agentStream: Stream; clientStream: Stream } {
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  return {
    agentStream: ndJsonStream(a2c.writable, c2a.readable),
    clientStream: ndJsonStream(c2a.writable, a2c.readable),
  };
}

/** A fake SDK so the agent runs with no live `claude`. getSessionMessages returns a
 *  canned transcript (one user prompt + one assistant reply). */
function fakeSdk(): AgentSdk {
  const history = [
    { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "hello agent" }] } },
    {
      type: "assistant",
      uuid: "uuid_a",
      message: { id: "msg_a", role: "assistant", model: "m", content: [{ type: "text", text: "hello human" }] },
    },
  ];
  return {
    query: (() => (async function* () {})()) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "forked" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => history) as unknown as AgentSdk["getSessionMessages"],
  };
}

async function main(): Promise<void> {
  const updates: Array<Record<string, unknown>> = [];
  const clientHandlers: Client = {
    async requestPermission() {
      return { outcome: { outcome: "cancelled" } };
    },
    async sessionUpdate(params: SessionNotification) {
      updates.push((params as unknown as { update: Record<string, unknown> }).update);
    },
  };

  const { agentStream, clientStream } = linkedStreams();
  serve(agentStream, (conn) => createAgent(conn, fakeSdk()));
  const client = new ClientSideConnection(() => clientHandlers, clientStream);

  const init = await client.initialize({
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  const caps = init.agentCapabilities as { loadSession?: boolean };
  console.error(`[poc] agentCapabilities.loadSession = ${caps.loadSession}`);

  // Scenario A — a NEUTRAL client: initialize + newSession only, never calls load.
  const ses = await client.newSession({ cwd: "/tmp", mcpServers: [] });
  const updatesAfterNeutral = updates.length;
  console.error(
    `[poc] Scenario A (neutral, no load): session=${typeof ses.sessionId === "string" ? "ok" : "?"}, ` +
      `session/update notifications received = ${updatesAfterNeutral} (expect 0 — unaffected)`,
  );

  // Scenario B — a reconnecting client that DOES call session/load.
  await client.loadSession({ sessionId: "prior-session-id", cwd: "/tmp", mcpServers: [] });
  const replayed = updates.slice(updatesAfterNeutral);
  const kinds = replayed.map((u) => u.sessionUpdate);
  console.error(`[poc] Scenario B (reconnect + session/load): replayed update kinds = ${JSON.stringify(kinds)}`);

  const hasUser = kinds.includes("user_message_chunk");
  const hasAgent = kinds.includes("agent_message_chunk");
  console.error("\n[poc] ===== VERDICT =====");
  console.error(`[poc] neutral client unaffected (0 updates without calling load): ${updatesAfterNeutral === 0}`);
  console.error(`[poc] reconnecting client got the replayed user turn:  ${hasUser}`);
  console.error(`[poc] reconnecting client got the replayed assistant turn: ${hasAgent}`);
  if (updatesAfterNeutral === 0 && hasUser && hasAgent) {
    console.error(
      "[poc] => loadSession:true is SAFE to advertise: it is client-initiated (pure opt-in); a neutral\n" +
        "[poc]    client that never calls it sees nothing, and the handler replays correctly when called.\n" +
        "[poc]    DECISION: accept (no guard needed).",
    );
  } else {
    console.error("[poc] => unexpected — inspect the output above.");
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("[poc] ERROR:", e);
  process.exit(1);
});
