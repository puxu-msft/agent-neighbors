import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TestAcpClient } from "./acp-client.ts";

// Gate A — the stdio `agent` × default Local-SDK path, staged cheap→expensive. This is the
// PRIMARY production path (`bunx claude-acp` under an editor): a spawned `src/index.ts` speaking
// real ACP over stdin/stdout, driving the SDK `query()` subprocess. It grew out of the old
// initialize-only smoke test into a tiered E2E so ONE file covers the whole path while the free
// stages still give fast dev-loop feedback:
//
//   Stage 1 (FREE, always)      — boot + handshake + stdout-pollution guard. No turn, no claude.
//   Stage 2 (FREE, always)      — a full TURN through the real spawned process + real ACP wire,
//                                 with test/support/fake-claude-query.mjs standing in for claude
//                                 (a deterministic stream-json oracle pointed at via the
//                                 CLAUDE_CODE_EXECUTABLE escape hatch). This closes the gap that
//                                 smoke (init-only), dc-smoke (no wire), and transport-parity
//                                 (fake SDK) each left open: no single test drove a turn through a
//                                 real spawned index.ts over the real stdio wire.
//   Stage 3 (BILLED, opt-in)    — one real-claude turn for inference realism. Runs only under
//                                 RC_E2E_BILL=1 (spends credits); otherwise skipped, never a
//                                 silent pass.
//
// `bun test` runs stages 1-2 (free, ~1s). `RC_E2E_BILL=1 bun test test/smoke.test.ts` adds stage 3.

const AGENT_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const FAKE_QUERY = fileURLToPath(new URL("./support/fake-claude-query.mjs", import.meta.url));
const BILL = process.env.RC_E2E_BILL === "1";

function client(env: Record<string, string | undefined>): TestAcpClient {
  const c = new TestAcpClient({
    command: process.execPath, // bun (ship runtime)
    args: [AGENT_ENTRY],
    env,
    onPermission: () => ({ outcome: "selected", optionId: "allow" }),
  });
  c.start();
  return c;
}

// ---------------------------------------------------------------------------
// Stage 1 — boot + handshake (FREE). The one test on the real transport + real runtime, so also
// the STDOUT-POLLUTION guard: index.ts redirects console.* to stderr so the NDJSON channel stays
// clean. No claude is spawned (D6 defers that to the first prompt).
// ---------------------------------------------------------------------------
describe("Gate A / stage 1 — stdio agent boot (free)", () => {
  let c: TestAcpClient;
  beforeEach(() => {
    c = client({ CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-gatea-s1" });
  });
  afterEach(async () => {
    await c.close();
  });

  it("completes the ACP initialize handshake over stdio", async () => {
    const result = await c.initialize();
    expect(result.protocolVersion).toBe(1);
    expect(result.agentInfo).toMatchObject({ name: expect.any(String) });
  });

  it("does not pollute stdout with non-JSON output", async () => {
    await c.initialize();
    expect(c.malformedStdoutLines).toEqual([]);
  });

  it("creates a session", async () => {
    await c.initialize();
    const session = await c.newSession({ cwd: process.cwd() });
    expect(typeof session.sessionId).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// Stage 2 — a full turn through the REAL spawned process + REAL ACP wire, claude faked by the
// deterministic stream-json oracle (FREE). Proves the turn path the front-end I/O shell
// (src/frontend/stdio.ts) actually runs: hook assembly, streaming input, the SDK query()
// subprocess protocol, permission round-trip, and enrichment — none of which the init-only boot
// or the fake-SDK in-process tests exercise on a real spawned turn.
// ---------------------------------------------------------------------------
describe("Gate A / stage 2 — full turn over the real stdio wire, faked claude (free)", () => {
  let c: TestAcpClient;
  beforeEach(() => {
    c = client({
      CLAUDE_CODE_EXECUTABLE: FAKE_QUERY, // escape hatch → SDK spawns the oracle instead of claude
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-gatea-s2",
    });
  });
  afterEach(async () => {
    await c.close();
  });

  it("drives a text turn end to end: streamed assistant text + end_turn, no stdout pollution", async () => {
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: "/tmp" });
    const res = await c.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(c.updates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(true);
    expect(JSON.stringify(c.updates)).toContain("READY"); // the oracle's deterministic reply
    expect(c.malformedStdoutLines).toEqual([]);
  });

  it("drives a tool turn: canUseTool → session/request_permission round-trip → tool_call surfaced → end_turn", async () => {
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: "/tmp" });
    const res = await c.prompt({ sessionId, prompt: [{ type: "text", text: "USE_TOOL please" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(c.agentRequests.some((a) => a.method === "session/request_permission")).toBe(true);
    expect(c.updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
    expect(c.malformedStdoutLines).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Stage 3 — one REAL-claude turn (BILLED, opt-in). Confirms the same wire against real inference.
// Skipped unless RC_E2E_BILL=1 (spends credits); a skip is loud, never a silent pass. Needs a
// logged-in claude resolvable by bun (its global cache) or CLAUDE_CODE_EXECUTABLE set.
// ---------------------------------------------------------------------------
describe("Gate A / stage 3 — real claude turn (billed, RC_E2E_BILL=1)", () => {
  it.skipIf(!BILL)(
    "drives a real turn to end_turn with nonzero usage",
    async () => {
      const c = client({ CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-gatea-s3-billed" });
      try {
        await c.initialize();
        const { sessionId } = await c.newSession({ cwd: "/tmp" });
        const res = await c.prompt({
          sessionId,
          prompt: [
            { type: "text", text: "Reply with exactly the single word READY and nothing else." },
          ],
        });
        expect(res.stopReason).toBe("end_turn");
        const usage = res.usage as { totalTokens?: number } | undefined;
        expect((usage?.totalTokens ?? 0) > 0).toBe(true);
        expect(c.malformedStdoutLines).toEqual([]);
      } finally {
        await c.close();
      }
    },
    60000,
  );
});
