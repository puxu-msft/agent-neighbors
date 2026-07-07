import { describe, expect, it } from "bun:test";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import type { Stream } from "@agentclientprotocol/sdk";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { serve as serveStream } from "../src/serve.ts";
import { createAgent } from "../src/agent.ts";
import { createAcpServer } from "../src/frontend/server.ts";
import { serve as serveListen, type ServerHandle } from "../src/server/listen.ts";
import type { Config } from "../src/config.ts";
import type { AgentSdk } from "../src/session.ts";
import { makeParityFake, PARITY_PROMPTS } from "./support/parity-sdk.ts";

// THREE-TRANSPORT PARITY (design §12 / plan §7 Phase 3). The SAME engine sits behind
// three transports — the in-memory stdio-equivalent ndJson pipe (what frontend/stdio
// wires over process stdio), a real Bun.serve WebSocket, and a real Bun.serve
// streamable HTTP/SSE. Each is driven by the SDK's OWN client transport as an
// independent oracle (self-consistent-needs-independent-oracle): createWebSocketStream
// / createHttpStream / ndJsonStream + ClientSideConnection — never a hand-rolled client.
//
// The parity CORE (shared assertions) is that the observable engine output — the
// session/update frame SEQUENCE, the request_permission round-trip + honoured decision,
// the cancel outcome, the _meta enrichment — is IDENTICAL across all three transports.
// We assert that by recording each transport's behaviour and comparing the recordings,
// not by byte-pinning a template (tests-behavior-not-template-text).

function cfg(overrides: Partial<Config> = {}): Config {
  return {
    mode: "server",
    host: "127.0.0.1",
    port: undefined, // 0 → a random free port
    authToken: undefined,
    allowedOrigins: [],
    allowNoAuth: true, // auth itself is unit-tested in server-auth.test.ts + server-ws.test.ts
    sessionConfigDirBase: undefined,
    sessionNamespacePrefix: undefined,
    maxSessions: 8,
    sessionIdleTtlMs: 0, // idle eviction off — not under test here
    ...overrides,
  };
}

// ---- transport fixtures -------------------------------------------------------

interface Fixture {
  clientStream: Stream;
  stop(): Promise<void>;
}
type MakeFixture = (sdk: AgentSdk) => Fixture;

/** In-memory ndJson byte pipe — the SAME `serve()` + `ndJsonStream` the stdio
 *  front-end wires over process stdin/stdout, minus the subprocess. This is the
 *  "stdio" leg of the matrix (no port → no bearer/Origin assertions). */
const inMemoryFixture: MakeFixture = (sdk) => {
  const a2c = new TransformStream<Uint8Array, Uint8Array>();
  const c2a = new TransformStream<Uint8Array, Uint8Array>();
  const agentStream = ndJsonStream(a2c.writable, c2a.readable);
  const clientStream = ndJsonStream(c2a.writable, a2c.readable);
  const { connection } = serveStream(agentStream, (conn) => createAgent(conn, sdk));
  return {
    clientStream,
    stop: async () => {
      await a2c.writable.close().catch(() => {});
      // A real bounded barrier: await the connection's teardown, but don't hang the
      // suite if it never resolves (100ms is ample for the in-memory pipe).
      await Promise.race([connection.closed, new Promise((r) => setTimeout(r, 100))]);
    },
  };
};

/** A real Bun.serve, driven over the SDK's WebSocket client transport. */
const wsFixture: MakeFixture = (sdk) => {
  const handle: ServerHandle = serveListen(cfg(), createAcpServer(cfg(), { sdk }));
  const clientStream = createWebSocketStream(`ws://127.0.0.1:${handle.port}`, {
    WebSocket: WebSocket as never,
  });
  return { clientStream, stop: () => handle.stop() };
};

/** A real Bun.serve, driven over the SDK's streamable-HTTP/SSE client transport. */
const httpFixture: MakeFixture = (sdk) => {
  const handle: ServerHandle = serveListen(cfg(), createAcpServer(cfg(), { sdk }));
  const clientStream = createHttpStream(`http://127.0.0.1:${handle.port}`);
  return { clientStream, stop: () => handle.stop() };
};

const TRANSPORTS: Array<{ name: string; make: MakeFixture }> = [
  { name: "stdio (in-memory ndJson)", make: inMemoryFixture },
  { name: "ws (Bun.serve)", make: wsFixture },
  { name: "http/sse (Bun.serve)", make: httpFixture },
];

// ---- scenario ----------------------------------------------------------------

interface Recording {
  /** `_meta.claudeCode` enrichment present on the initialize result. */
  initMetaPresent: boolean;
  /** session/update `sessionUpdate` kinds for the fixed normal prompt. */
  normalFrames: string[];
  /** kinds for the tool-allow prompt (includes the honoured follow-up). */
  toolAllowFrames: string[];
  /** kinds for the tool-reject prompt. */
  toolRejectFrames: string[];
  /** the permission-request tool-call titles the client saw, in order. */
  permissionTitles: string[];
  /** what the agent's canUseTool resolved to per tool turn (decision honoured). */
  permissionOutcomes: string[];
  /** at least one session/update frame carried `_meta.claudeCode` (usage). */
  anyFrameMeta: boolean;
  /** stopReason for the normal prompt (end_turn) and the cancelled prompt. */
  normalStop: string;
  cancelStop: string;
  interruptCalls: number;
}

type UpdateParams = { update: { sessionUpdate?: string; _meta?: { claudeCode?: unknown } } };
type PermParams = { toolCall?: { title?: string } };

async function runScenario(make: MakeFixture): Promise<Recording> {
  const fake = makeParityFake();
  const fixture = make(fake.sdk);

  let frames: string[] = [];
  let anyFrameMeta = false;
  const permissionTitles: string[] = [];
  // The client's decision for the NEXT permission request (scenario sets it per turn).
  let nextDecision: "allow" | "reject" = "allow";

  const client = new ClientSideConnection(
    () => ({
      async requestPermission(params: unknown) {
        permissionTitles.push(String((params as PermParams).toolCall?.title ?? ""));
        return { outcome: { outcome: "selected", optionId: nextDecision } };
      },
      async sessionUpdate(params: unknown) {
        const update = (params as UpdateParams).update;
        frames.push(String(update.sessionUpdate));
        if (update._meta?.claudeCode !== undefined) {
          anyFrameMeta = true;
        }
      },
    }),
    fixture.clientStream,
  );

  try {
    const init = await client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const initMetaPresent =
      (init.agentCapabilities as { _meta?: { claudeCode?: unknown } })?._meta?.claudeCode !==
      undefined;

    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] });

    // 1) fixed normal prompt → deterministic frame sequence.
    frames = [];
    const normal = await client.prompt({
      sessionId,
      prompt: [{ type: "text", text: PARITY_PROMPTS.normal }],
    });
    const normalFrames = frames;

    // 2) tool prompt, client ALLOWS → decision honoured.
    frames = [];
    nextDecision = "allow";
    await client.prompt({ sessionId, prompt: [{ type: "text", text: PARITY_PROMPTS.toolAllow }] });
    const toolAllowFrames = frames;

    // 3) tool prompt, client REJECTS → decision honoured (deny).
    frames = [];
    nextDecision = "reject";
    await client.prompt({ sessionId, prompt: [{ type: "text", text: PARITY_PROMPTS.toolReject }] });
    const toolRejectFrames = frames;

    // 4) cancellable prompt → session/cancel interrupts the turn.
    frames = [];
    const cancelP = client.prompt({
      sessionId,
      prompt: [{ type: "text", text: PARITY_PROMPTS.cancel }],
    });
    await waitUntil(() => frames.includes("agent_message_chunk")); // turn active (assistant streamed)
    await client.cancel({ sessionId });
    const cancel = await cancelP;

    return {
      initMetaPresent,
      normalFrames,
      toolAllowFrames,
      toolRejectFrames,
      permissionTitles,
      permissionOutcomes: fake.permissionOutcomes(),
      anyFrameMeta,
      normalStop: String(normal.stopReason),
      cancelStop: String(cancel.stopReason),
      interruptCalls: fake.interruptCalls(),
    };
  } finally {
    await fixture.stop();
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ---- tests -------------------------------------------------------------------

describe("three-transport parity", () => {
  const recordings: Record<string, Recording> = {};

  // Per-transport: each transport independently satisfies the full behaviour suite
  // (the ✓ rows of the matrix). Recordings are stashed for the cross-transport
  // equality assertion that follows.
  for (const t of TRANSPORTS) {
    it(`${t.name}: behaviour suite (frames + permission + cancel + _meta)`, async () => {
      const rec = await runScenario(t.make);
      recordings[t.name] = rec;

      // Frame sequence is non-trivial (guards against a vacuous empty-equals-empty parity).
      expect(rec.normalFrames).toContain("agent_message_chunk");
      expect(rec.normalStop).toBe("end_turn");

      // request_permission round-trip completed for BOTH tool turns, decisions honoured.
      expect(rec.permissionTitles).toHaveLength(2);
      expect(rec.permissionOutcomes).toEqual(["allow", "deny"]);
      // The honoured decision is observable in the follow-up assistant text frame.
      expect(rec.toolAllowFrames).toContain("agent_message_chunk");
      expect(rec.toolRejectFrames).toContain("agent_message_chunk");

      // session/cancel interrupted the turn.
      expect(rec.cancelStop).toBe("cancelled");
      expect(rec.interruptCalls).toBeGreaterThan(0);

      // _meta.claudeCode enrichment present (init + a usage frame) and neutral-ignorable
      // (the scenario client ignores unknown _meta and still completes every turn).
      expect(rec.initMetaPresent).toBe(true);
      expect(rec.anyFrameMeta).toBe(true);
    });
  }

  // The parity CORE: identical engine output across transports. Runs after the three
  // per-transport tests populate `recordings`.
  it("all transports emit the IDENTICAL frame sequence + outcomes (parity core)", () => {
    const [base, ...rest] = TRANSPORTS.map((t) => t.name);
    const b = base !== undefined ? recordings[base] : undefined;
    expect(b).toBeDefined();
    for (const n of rest) {
      const r = recordings[n];
      expect(r, `${n} recorded`).toBeDefined();
      expect(r!.normalFrames, `${n} normalFrames == ${base}`).toEqual(b!.normalFrames);
      expect(r!.toolAllowFrames, `${n} toolAllowFrames == ${base}`).toEqual(b!.toolAllowFrames);
      expect(r!.toolRejectFrames, `${n} toolRejectFrames == ${base}`).toEqual(b!.toolRejectFrames);
      expect(r!.permissionOutcomes, `${n} permissionOutcomes == ${base}`).toEqual(
        b!.permissionOutcomes,
      );
      expect(r!.normalStop, `${n} normalStop == ${base}`).toBe(b!.normalStop);
      expect(r!.cancelStop, `${n} cancelStop == ${base}`).toBe(b!.cancelStop);
    }
  });
});
