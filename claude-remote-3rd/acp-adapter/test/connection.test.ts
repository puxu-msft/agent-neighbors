import { afterEach, describe, expect, it } from "bun:test";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import type { Client, Stream } from "@agentclientprotocol/sdk";
import { serve } from "../src/serve.ts";
import { createAgent } from "../src/agent.ts";
import { Pushable } from "../src/pushable.ts";
import type { AgentSdk } from "../src/session.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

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

// ---- long-lived-query fakes for the integration tests -------------------------

function initMsg(sid: string): SdkMessage {
  return { type: "system", subtype: "init", session_id: sid, uuid: "u0" } as unknown as SdkMessage;
}
function echoMsg(uuid: string): SdkMessage {
  return {
    type: "user",
    message: { role: "user", content: "hi" },
    parent_tool_use_id: null,
    uuid,
    isReplay: true,
  } as unknown as SdkMessage;
}
function assistantMsg(text: string): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "uuid_1",
    message: {
      id: "msg_1",
      role: "assistant",
      model: "claude-opus-4-8[1m]",
      content: [{ type: "text", text }],
    },
  } as unknown as SdkMessage;
}
function resultMsg(): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    uuid: "u2",
    usage: { input_tokens: 3, output_tokens: 2 },
    total_cost_usd: 0,
    stop_reason: "end_turn",
  } as unknown as SdkMessage;
}
function idleMsg(): SdkMessage {
  return { type: "system", subtype: "status", state: "idle", uuid: "ui" } as unknown as SdkMessage;
}

/** A long-lived fake SDK. `respondWithResult`: true → auto-emit a terminal result
 *  (happy path); false → emit echo+assistant then WAIT, and on interrupt() emit a
 *  trailing idle (so a cancel settles the turn). */
function fakeSdk(respondWithResult: boolean): AgentSdk {
  return {
    query: ((args: {
      prompt: AsyncIterable<{ uuid?: string }>;
      options?: Record<string, unknown>;
    }) => {
      const options = args.options ?? {};
      const sid = (options.sessionId as string) ?? (options.resume as string) ?? "sess";
      const out = new Pushable<SdkMessage>();
      out.push(initMsg(sid));
      const iter = out[Symbol.asyncIterator]();
      void (async () => {
        for await (const um of args.prompt) {
          out.push(echoMsg(um.uuid ?? "u?"));
          out.push(assistantMsg("hello world"));
          if (respondWithResult) {
            out.push(resultMsg());
          }
        }
      })();
      return {
        next: () => iter.next(),
        async interrupt() {
          if (!respondWithResult) {
            out.push(idleMsg()); // the SDK yields a trailing idle → cancelled
          }
        },
        close() {
          out.end();
        },
        async initializationResult() {
          return {};
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => []) as unknown as AgentSdk["getSessionMessages"],
  };
}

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
    expect(enhanced?.usage).toBe(true);

    const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    expect(typeof session.sessionId).toBe("string");
  });

  it("drives a prompt end-to-end through the long-lived consumer (fake query injected)", async () => {
    const { agentStream, clientStream } = linkedStreams();
    // Inject the fake SDK into the real agent/session/consumer stack via serve().
    const { connection: agentConn } = serve(agentStream, (conn) =>
      createAgent(conn, fakeSdk(true)),
    );
    const frames: string[] = [];
    const client = new ClientSideConnection(
      () => ({
        async requestPermission() {
          return { outcome: { outcome: "cancelled" } };
        },
        async sessionUpdate(params) {
          frames.push(
            String((params as { update: { sessionUpdate?: string } }).update.sessionUpdate),
          );
        },
      }),
      clientStream,
    );
    cleanup = async () => {
      await Promise.race([agentConn.closed, Promise.resolve()]);
    };

    await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const res = await client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    // The whole ACP wire + the long-lived consumer ran: the turn settled end_turn
    // with the reducer's usage, and the assistant text reached the client.
    expect(res.stopReason).toBe("end_turn");
    expect(frames).toContain("agent_message_chunk");
  });

  it("drives a cancel end-to-end: interrupt → trailing idle settles the turn cancelled", async () => {
    const { agentStream, clientStream } = linkedStreams();
    const { connection: agentConn } = serve(agentStream, (conn) =>
      createAgent(conn, fakeSdk(false)),
    );
    let sawAssistant!: () => void;
    const assistantSeen = new Promise<void>((r) => (sawAssistant = r));
    const client = new ClientSideConnection(
      () => ({
        async requestPermission() {
          return { outcome: { outcome: "cancelled" } };
        },
        async sessionUpdate(params) {
          if (
            (params as { update: { sessionUpdate?: string } }).update.sessionUpdate ===
            "agent_message_chunk"
          ) {
            sawAssistant();
          }
        },
      }),
      clientStream,
    );
    cleanup = async () => {
      await Promise.race([agentConn.closed, Promise.resolve()]);
    };

    await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const p = client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    await assistantSeen; // the turn is active (assistant streamed) but has no result yet
    await client.cancel({ sessionId });
    const res = await p;
    expect(res.stopReason).toBe("cancelled");
  });

  it("closing the connection disposes the agent (serve wires connection.closed → dispose)", async () => {
    // A stream whose input readable we can end, to trigger connection.closed.
    const agentIn = new TransformStream<Uint8Array, Uint8Array>();
    const agentOut = new TransformStream<Uint8Array, Uint8Array>();
    const stream = ndJsonStream(agentOut.writable, agentIn.readable);
    let disposed = false;
    const { connection: agentConn } = serve(stream, (conn) => {
      const agent = createAgent(conn, fakeSdk(true));
      return {
        ...agent,
        dispose: async () => {
          disposed = true;
          await agent.dispose();
        },
      };
    });
    // End the agent's input → AgentSideConnection.closed resolves → serve()'s handler
    // runs agent.dispose() (teardown-all).
    await agentIn.writable.getWriter().close();
    await agentConn.closed;
    await new Promise((r) => setTimeout(r, 0)); // let the closed.then(dispose) run
    expect(disposed).toBe(true);
    cleanup = undefined;
  });

  it("a dispose failure on connection close is caught (not an unhandled rejection)", async () => {
    const agentIn = new TransformStream<Uint8Array, Uint8Array>();
    const agentOut = new TransformStream<Uint8Array, Uint8Array>();
    const stream = ndJsonStream(agentOut.writable, agentIn.readable);
    let disposeCalled = false;
    const { connection: agentConn } = serve(stream, (conn) => {
      const agent = createAgent(conn, fakeSdk(true));
      return {
        ...agent,
        dispose: async () => {
          disposeCalled = true;
          throw new Error("teardown boom");
        },
      };
    });
    await agentIn.writable.getWriter().close();
    await agentConn.closed;
    await new Promise((r) => setTimeout(r, 0)); // let disposeOnClose run + catch
    // The throw was caught (logged, not rethrown) — the test reaching here without an
    // unhandled rejection crashing the run is the assertion; dispose was invoked.
    expect(disposeCalled).toBe(true);
    cleanup = undefined;
  });
});
