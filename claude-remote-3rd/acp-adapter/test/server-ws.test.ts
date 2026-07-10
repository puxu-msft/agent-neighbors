import { afterEach, describe, expect, it } from "bun:test";
import { ClientSideConnection } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createAcpServer } from "../src/frontend/server.ts";
import { serve, type ServerHandle } from "../src/server/listen.ts";
import { Pushable } from "../src/pushable.ts";
import type { Config } from "../src/config.ts";
import type { AgentSdk } from "../src/session.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

// End-to-end WS transport test through a REAL Bun.serve on a random port, driven by
// the SDK's OWN client transport (createWebSocketStream + ClientSideConnection) as an
// independent oracle (self-consistent-needs-independent-oracle) — not a hand-rolled
// client. Exercises listen.ts (fetch→auth→upgrade, websocket.open→accept) + the
// ws-adapter shim + AcpServer + createAgent + the long-lived consumer, with a fake
// SDK query so there is no live `claude`. Also asserts auth rejects at the entry.

function cfg(overrides: Partial<Config> = {}): Config {
  return {
    mode: "server",
    host: "127.0.0.1",
    port: undefined, // 0 → a random free port
    authToken: undefined,
    allowedOrigins: [],
    allowNoAuth: true, // loopback no-auth: auth itself is unit-tested in server-auth.test.ts
    sessionConfigDirBase: undefined,
    sessionNamespacePrefix: undefined,
    maxSessions: 8,
    sessionIdleTtlMs: 0, // idle eviction off — not under test here
    ...overrides,
  };
}

function initMsg(sid: string): SdkMessage {
  return { type: "system", subtype: "init", session_id: sid, uuid: "u0" } as unknown as SdkMessage;
}
function fakeSdk(onClose?: () => void): AgentSdk {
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
              model: "claude-opus-4-8[1m]",
              content: [{ type: "text", text: "hello ws" }],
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
          onClose?.();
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

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return pred();
}

describe("WS transport — end-to-end through a real Bun.serve", () => {
  let handle: ServerHandle | undefined;
  afterEach(async () => {
    await handle?.stop();
    handle = undefined;
  });

  it("initialize + newSession + prompt round-trip over the WebSocket wire", async () => {
    handle = serve(cfg(), createAcpServer(cfg(), { sdk: fakeSdk() }));
    const frames: string[] = [];
    const stream = createWebSocketStream(`ws://127.0.0.1:${handle.port}`, {
      WebSocket: WebSocket as never,
    });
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
      stream,
    );

    const init = await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(init.protocolVersion).toBe(1);
    expect(init.agentInfo).toMatchObject({ name: "claude-acp" });

    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    expect(typeof sessionId).toBe("string");

    const res = await client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(frames).toContain("agent_message_chunk");
  });

  it("closing the WS connection disposes the connection's sessions — C1 (deferred dispose fires)", async () => {
    let closeCount = 0;
    handle = serve(cfg(), createAcpServer(cfg(), { sdk: fakeSdk(() => closeCount++) }));
    const stream = createWebSocketStream(`ws://127.0.0.1:${handle.port}`, {
      WebSocket: WebSocket as never,
    });
    const client = new ClientSideConnection(
      () => ({
        async requestPermission() {
          return { outcome: { outcome: "cancelled" } };
        },
        async sessionUpdate() {},
      }),
      stream,
    );
    await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    await client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }); // spawns the long-lived query
    expect(closeCount).toBe(0);
    // Close the client side → server sees inbound EOF → conn.closed → the DEFERRED
    // disposeOnClose runs → agent.dispose() → runtime.teardown() → query.close().
    // Without the queueMicrotask defer (C1), dispose would silently never fire.
    await stream.writable.close();
    expect(await waitUntil(() => closeCount > 0)).toBe(true);
  });

  it("rejects a WS/HTTP request with a missing/bad bearer at the entry (before the SDK)", async () => {
    const authed = cfg({ authToken: "s3cr3t", allowNoAuth: false });
    handle = serve(authed, createAcpServer(authed, { sdk: fakeSdk() }));
    const base = `http://127.0.0.1:${handle.port}`;
    // No token → 401 before any upgrade/SDK handling.
    const noTok = await fetch(base, { headers: { upgrade: "websocket" } });
    expect(noTok.status).toBe(401);
    await noTok.body?.cancel();
    // Wrong token → 401.
    const badTok = await fetch(base, { headers: { authorization: "Bearer nope" } });
    expect(badTok.status).toBe(401);
    await badTok.body?.cancel();
    // Correct token passes auth (not 401 — the SDK then handles the HTTP request).
    const goodTok = await fetch(base, { headers: { authorization: "Bearer s3cr3t" } });
    expect(goodTok.status).not.toBe(401);
    await goodTok.body?.cancel();
  });

  it("rejects a disallowed browser Origin with 403", async () => {
    const authed = cfg({
      authToken: "s3cr3t",
      allowNoAuth: false,
      allowedOrigins: ["https://zed.dev"],
    });
    handle = serve(authed, createAcpServer(authed, { sdk: fakeSdk() }));
    const res = await fetch(`http://127.0.0.1:${handle.port}`, {
      headers: { authorization: "Bearer s3cr3t", origin: "http://evil.example" },
    });
    expect(res.status).toBe(403);
    await res.body?.cancel();
  });
});
