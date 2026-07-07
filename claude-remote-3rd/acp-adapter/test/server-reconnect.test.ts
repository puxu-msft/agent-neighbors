import { afterEach, describe, expect, it } from "bun:test";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createAcpServer } from "../src/frontend/server.ts";
import { serve, type ServerHandle } from "../src/server/listen.ts";
import { ServerRegistry } from "../src/server/registry.ts";
import { Pushable } from "../src/pushable.ts";
import type { Config } from "../src/config.ts";
import type { AgentSdk } from "../src/session.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

// End-to-end RECONNECT over a real Bun.serve WS wire (design §12 reconnect row / plan
// §7 Phase 4b): a session created on one connection is torn down by idle eviction, then
// a FRESH connection re-materialises it via `session/load` — the on-disk transcript
// (the fake's getSessionMessages) replays as session/update frames, and the registry's
// release-on-teardown lets the new connection re-claim the id. Also proves the
// single-owner guard over the wire (two live connections cannot both own one id). Driven
// by the SDK's own ws client transport as an independent oracle; no live `claude`.

function cfg(overrides: Partial<Config> = {}): Config {
  return {
    mode: "server",
    host: "127.0.0.1",
    port: undefined,
    authToken: undefined,
    allowedOrigins: [],
    allowNoAuth: true,
    sessionConfigDirBase: undefined,
    sessionNamespacePrefix: undefined,
    maxSessions: 8,
    sessionIdleTtlMs: 0, // the test drives registry.evictIdle directly (deterministic clock)
    ...overrides,
  };
}

/** The persisted transcript a reconnecting client replays. */
const TRANSCRIPT = [
  {
    type: "user",
    uuid: "u_hist",
    message: { role: "user", content: [{ type: "text", text: "earlier question" }] },
  },
  {
    type: "assistant",
    uuid: "uuid_hist",
    message: {
      id: "msg_hist",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "earlier answer" }],
    },
  },
];

function initMsg(sid: string): SdkMessage {
  return { type: "system", subtype: "init", session_id: sid, uuid: "u0" } as unknown as SdkMessage;
}

/** A fake that spawns a query per session (so the registry counts it spawned/evictable)
 *  and serves the persisted TRANSCRIPT for replay on reconnect. */
function fakeSdk(): AgentSdk {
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
          out.push({
            type: "user",
            message: { role: "user", content: "hi" },
            parent_tool_use_id: null,
            uuid: um.uuid ?? "u?",
            isReplay: true,
          } as unknown as SdkMessage);
          out.push({
            type: "assistant",
            parent_tool_use_id: null,
            uuid: "uuid_1",
            message: {
              id: "msg_1",
              role: "assistant",
              model: "m",
              content: [{ type: "text", text: "live reply" }],
            },
          } as unknown as SdkMessage);
          out.push({
            type: "result",
            subtype: "success",
            uuid: "u2",
            usage: { input_tokens: 3, output_tokens: 2 },
            total_cost_usd: 0,
            stop_reason: "end_turn",
          } as unknown as SdkMessage);
        }
      })();
      return {
        next: () => iter.next(),
        async interrupt() {},
        close() {
          out.end();
        },
        async initializationResult() {
          return {};
        },
      };
    }) as unknown as AgentSdk["query"],
    forkSession: (async () => ({ sessionId: "f" })) as unknown as AgentSdk["forkSession"],
    getSessionMessages: (async () => TRANSCRIPT) as unknown as AgentSdk["getSessionMessages"],
  };
}

/** Streams opened by connect(), closed in afterEach before the server stops. */
const openStreams: Array<{ writable: WritableStream }> = [];

function connect(
  port: number,
  onFrame?: (kind: string, text: string | undefined) => void,
): {
  client: ClientSideConnection;
  stream: ReturnType<typeof createWebSocketStream>;
} {
  const stream = createWebSocketStream(`ws://127.0.0.1:${port}`, { WebSocket: WebSocket as never });
  openStreams.push(stream);
  const client = new ClientSideConnection(
    () => ({
      async requestPermission() {
        return { outcome: { outcome: "cancelled" } };
      },
      async sessionUpdate(params) {
        const u = (params as { update: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        onFrame?.(String(u.sessionUpdate), u.content?.text);
      },
    }),
    stream,
  );
  return { client, stream };
}

const clientCaps = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

describe("server reconnect (Phase 4b) — session/load over the wire after eviction", () => {
  let handle: ServerHandle | undefined;
  afterEach(async () => {
    // Close client streams before stopping the server (avoids benign client-side socket
    // errors on an abrupt server stop), then tear the server down.
    for (const s of openStreams.splice(0)) {
      await s.writable.close().catch(() => {});
    }
    await handle?.stop();
    handle = undefined;
  });

  it("a fresh connection re-loads an idle-evicted session and replays its transcript", async () => {
    let clock = 1_000;
    const registry = new ServerRegistry({ maxSessions: 8, now: () => clock });
    handle = serve(cfg(), createAcpServer(cfg(), { sdk: fakeSdk(), registry }));

    // Connection A: create a session and run a turn (spawns the query → registry counts it).
    const a = connect(handle.port);
    await a.client.initialize({ protocolVersion: 1, clientCapabilities: clientCaps });
    const { sessionId } = await a.client.newSession({ cwd: process.cwd(), mcpServers: [] });
    await a.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });

    // The session goes idle; time passes; the idle sweep reclaims its subprocess.
    clock = 1_000 + 60 * 60_000; // 1 hour later
    await registry.evictIdle(30 * 60_000); // TTL 30 min → the idle session is evicted

    // Connection B: a brand-new connection re-loads the SAME id. The transcript replays,
    // and the load resolves only because eviction released the id for re-claim.
    const framesB: Array<{ kind: string; text: string | undefined }> = [];
    const b = connect(handle.port, (kind, text) => framesB.push({ kind, text }));
    await b.client.initialize({ protocolVersion: 1, clientCapabilities: clientCaps });
    const res = await b.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] });
    expect(res).toEqual({});

    const kinds = framesB.map((f) => f.kind);
    expect(kinds).toContain("user_message_chunk"); // past user turn surfaced (replay-only)
    expect(kinds).toContain("agent_message_chunk"); // past assistant reply
    expect(framesB.find((f) => f.kind === "user_message_chunk")?.text).toBe("earlier question");
    expect(framesB.find((f) => f.kind === "agent_message_chunk")?.text).toBe("earlier answer");
  });

  it("a second LIVE connection cannot load a session still owned by the first (single-owner over the wire)", async () => {
    const registry = new ServerRegistry({ maxSessions: 8 });
    handle = serve(cfg(), createAcpServer(cfg(), { sdk: fakeSdk(), registry }));

    const a = connect(handle.port);
    await a.client.initialize({ protocolVersion: 1, clientCapabilities: clientCaps });
    const { sessionId } = await a.client.newSession({ cwd: process.cwd(), mcpServers: [] });
    await a.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }); // A owns + spawned

    // B connects while A is still live and owns the id → load must be rejected.
    const b = connect(handle.port);
    await b.client.initialize({ protocolVersion: 1, clientCapabilities: clientCaps });
    await expect(
      b.client.loadSession({ sessionId, cwd: process.cwd(), mcpServers: [] }),
    ).rejects.toThrow(/in use on another connection/);
  });
});
