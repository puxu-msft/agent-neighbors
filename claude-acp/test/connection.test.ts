import { afterEach, describe, expect, it } from "bun:test";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import type { Client, Stream } from "@agentclientprotocol/sdk";
import { serve } from "../src/serve.ts";

// In-process integration test of the full wiring (serve.ts + agent.ts) over a
// real ACP JSON-RPC connection, without a subprocess. Two identity byte pipes
// link an AgentSideConnection (via serve()) to the SDK's ClientSideConnection,
// so the actual serialization + dispatch path is exercised and measured by
// coverage.

function linkedStreams(): { agentStream: Stream; clientStream: Stream } {
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  const agentStream = ndJsonStream(a2c.writable, c2a.readable);
  const clientStream = ndJsonStream(c2a.writable, a2c.readable);
  return { agentStream, clientStream };
}

const clientHandlers: Client = {
  async requestPermission() {
    return { outcome: { outcome: "cancelled" } };
  },
  async sessionUpdate() {
    // No updates expected from the no-op agent.
  },
};

describe("agent <-> client over an in-memory ACP connection", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("handshakes and opens a session over a real in-memory ACP connection", async () => {
    const { agentStream, clientStream } = linkedStreams();
    const { connection: agentConn } = serve(agentStream);
    const client = new ClientSideConnection(() => clientHandlers, clientStream);
    cleanup = async () => {
      await Promise.race([agentConn.closed, Promise.resolve()]);
    };

    const init = await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    expect(init.protocolVersion).toBe(1);
    expect(init.agentInfo).toMatchObject({ name: "claude-acp" });
    // Stage 1 advertises the enhancement capability block (flags off).
    const enhanced = (
      init.agentCapabilities as { _meta?: { claudeCode?: { enhanced?: { usage?: boolean } } } }
    )?._meta?.claudeCode?.enhanced;
    expect(enhanced?.usage).toBe(false);

    const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    expect(typeof session.sessionId).toBe("string");
    // prompt() drives the live SDK query() (spawns claude) — covered by the
    // stdio smoke test, not in-process here.
  });
});
