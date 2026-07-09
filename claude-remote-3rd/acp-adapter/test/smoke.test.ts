import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
//   Stage 2 (FREE, always)      — full TURNS through the real spawned process + real ACP wire,
//                                 with test/support/fake-claude-query.mjs standing in for claude
//                                 (a deterministic stream-json oracle pointed at via the
//                                 CLAUDE_CODE_EXECUTABLE escape hatch): a text turn, a tool turn,
//                                 a mid-turn CANCEL, and the CLAUDE_ACP_SHIM=on hybrid tap over a
//                                 faked turn. These close the gap that smoke (init-only), dc-smoke
//                                 (no wire), and transport-parity (fake SDK) each left open: no
//                                 single test drove a turn through a real spawned index.ts over the
//                                 real stdio wire. NOTE on what these absorb vs what stayed billed:
//                                 they cover the ADAPTER LOGIC deterministically (cancel wiring;
//                                 the tap's byte flow — which is claude-agnostic, also byte-exact-
//                                 unit-covered by shim-decode/shim-tap.test.ts). The narrow real-
//                                 claude proofs the retired scenarios also carried — real claude
//                                 honoring interrupt(), and the tap on a real claude stream — are
//                                 NOT re-run billed here (low-risk residual; see docs/deferred-
//                                 backlog.md). So this is deterministic coverage, not full billed
//                                 equivalence to dc-smoke/shim-e2e.
//   Stage 3 (BILLED, opt-in)    — real-claude turns for inference realism: a text turn (end_turn +
//                                 usage + session_id RECONCILE via a post-turn fork, absorbing
//                                 dc-smoke's F2), and real STEERING (tool-steer → steered OR FIFO,
//                                 absorbing steer-de-gate — a genuine mid-tool-timing
//                                 nondeterminism a fake cannot reproduce). Runs only under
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

/** Poll `pred` until true (deterministic turns settle in ms) or throw after `timeoutMs` —
 *  used to confirm a turn is genuinely in-flight before a mid-turn cancel (non-vacuous). */
async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor: condition not met within timeout");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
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

  it("cancels an in-flight turn over the wire: session/cancel → interrupt → cancelled settle", async () => {
    // Absorbs dc-smoke's cancel deterministically: a HANG turn streams a chunk then STAYS
    // OPEN (never self-settles), so we have a real in-flight window to cancel — no permission
    // race. The ONLY path to "cancelled" is the oracle receiving + answering the interrupt,
    // so stopReason "cancelled" is a non-vacuous proof the interrupt crossed the real wire.
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: "/tmp" });
    const turn = c.prompt({
      sessionId,
      prompt: [{ type: "text", text: "HANG until interrupted" }],
    });
    // Only cancel once the turn is genuinely in-flight (the oracle streamed its chunk),
    // else the cancel could no-op before the turn started (a vacuous green).
    await waitFor(() => c.updates.some((u) => u.sessionUpdate === "agent_message_chunk"));
    c.notify("session/cancel", { sessionId });
    const res = await turn;
    expect(res.stopReason).toBe("cancelled");
    expect(c.malformedStdoutLines).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Stage 2 (shim) — the CLAUDE_ACP_SHIM=on hybrid tap over a faked turn (FREE). Absorbs
// shim-e2e's UNIQUE value — that interposing the below-SDK tap does not corrupt the turn —
// without real claude: the SDK spawns the oracle THROUGH our spawnClaudeCodeProcess seam
// (pathToClaudeCodeExecutable=oracle → `bun <oracle>` as the child command), the taps mirror
// its below-SDK stream-json wire into the JSONL sink, and the turn still completes end_turn.
// ---------------------------------------------------------------------------
describe("Gate A / stage 2 — shim-on hybrid tap over a faked turn (free)", () => {
  let c: TestAcpClient;
  let outDir: string;
  let outFile: string;
  beforeEach(() => {
    // A 0700 temp dir (mkdtemp) — the JSONL sink REFUSES a group/other-writable parent,
    // so a bare /tmp (1777) would be rejected at factory construction.
    outDir = mkdtempSync(join(tmpdir(), "gatea-shim-"));
    outFile = join(outDir, "capture.jsonl");
    c = client({
      CLAUDE_CODE_EXECUTABLE: FAKE_QUERY, // SDK spawns the oracle...
      CLAUDE_ACP_SHIM: "on", // ...THROUGH the hybrid tap
      CLAUDE_ACP_SHIM_CAPTURE: "frames",
      CLAUDE_ACP_SHIM_OUT: outFile,
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-gatea-s2-shim",
    });
  });
  afterEach(async () => {
    await c.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  it("taps the below-SDK wire without corrupting the turn: end_turn + anchor frame captured", async () => {
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: "/tmp" });
    const res = await c.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
    // (b) FIDELITY — interposing the tap did not corrupt the wire / break teardown.
    expect(res.stopReason).toBe("end_turn");
    expect(c.malformedStdoutLines).toEqual([]);
    // (a) WIRING — the sink is an INDEPENDENT oracle: below-SDK frames the oracle itself
    // emitted, read straight off disk (synchronous O_APPEND writes, durable by end_turn),
    // never a value this test produced. Anchor on a frame that ALWAYS appears: the SDK→oracle
    // `control_request` handshake (in) OR the oracle→SDK `system:init` (out). No count
    // assertion. (Deliberately NOT hook_* — config-dependent, per shim-e2e.)
    const records = readFileSync(outFile, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { frameType?: string; frameSubtype?: string });
    expect(records.length).toBeGreaterThan(0);
    const sawControlRequest = records.some((r) => r.frameType === "control_request");
    const sawSystemInit = records.some(
      (r) => r.frameType === "system" && r.frameSubtype === "init",
    );
    expect(sawControlRequest || sawSystemInit).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Stage 3 — REAL-claude turns (BILLED, opt-in). Confirms the same wire against real
// inference. Skipped unless RC_E2E_BILL=1 (spends credits); a skip is loud, never a silent
// pass. Needs a logged-in claude resolvable by bun (its global cache) or CLAUDE_CODE_EXECUTABLE.
// ---------------------------------------------------------------------------
describe("Gate A / stage 3 — real claude turn (billed, RC_E2E_BILL=1)", () => {
  it.skipIf(!BILL)(
    "drives a real turn to end_turn with nonzero usage + session_id reconcile (post-turn fork)",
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
        // RECONCILE (absorbs dc-smoke F2): fork the session AFTER the first prompt. The fork
        // reads the SDK-reported session id reconciled DURING the turn; if reconcile never
        // fired it is undefined and unstable_forkSession throws resourceNotFound. A returned
        // fork sessionId is thus a non-vacuous, black-box proof the real session_id was
        // reconciled over the wire (the exact "fork-after-first-prompt" case dc-smoke gated).
        const fork = await c.request<{ sessionId?: string }>("session/fork", {
          sessionId,
          cwd: "/tmp",
        });
        expect(typeof fork.sessionId).toBe("string");
        expect((fork.sessionId ?? "").length > 0).toBe(true);
      } finally {
        await c.close();
      }
    },
    60000,
  );

  it.skipIf(!BILL)(
    "drives real steering: a tool-turn steer settles steered OR FIFO (both valid)",
    async () => {
      // Absorbs steer-de-gate's real steer (Task 7 / branch A). This GENUINELY needs real
      // claude: whether a 2nd prompt pushed mid-tool supersedes turn-1 (steer) or is
      // sequenced after it (FIFO) turns on real mid-tool timing a fake cannot reproduce.
      const c = client({ CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-gatea-s3-steer" });
      try {
        await c.initialize();
        const { sessionId } = await c.newSession({ cwd: "/tmp" });
        const p1 = c.prompt({
          sessionId,
          prompt: [
            {
              type: "text",
              text:
                "Using the Write tool, create ten files named step1.txt through step10.txt, " +
                "ONE AT A TIME in order, each containing just its number. Create them one per " +
                "tool call, do not batch. After each, note progress.",
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 3000)); // let turn-1 get into tool-use
        const p2 = c.prompt({
          sessionId,
          prompt: [
            {
              type: "text",
              text: "STEER: stop creating files right now. Do not create any more. Reply with only the word APPLE.",
            },
          ],
        });
        type SteerResp = {
          stopReason?: string;
          _meta?: { claudeCode?: { steered?: { steered?: boolean } } };
        };
        const [s1, s2] = (await Promise.all([p1, p2])) as [SteerResp, SteerResp];
        const steered = s1._meta?.claudeCode?.steered?.steered === true;
        // (steer) turn-1 cancelled+steered, turn-2 end_turn — 1 merged result; OR
        // (FIFO)  both end_turn — 2 results. BOTH are valid SDK outcomes (steer-de-gate's own
        // BA-1 nondeterminism tolerance): hard-asserting one branch would be flaky, so accept
        // either. That real-nondeterminism is exactly why this stays billed, not deterministic.
        const steerBranch =
          s1.stopReason === "cancelled" && steered && s2.stopReason === "end_turn";
        const fifoBranch = s1.stopReason === "end_turn" && s2.stopReason === "end_turn";
        expect(steerBranch || fifoBranch).toBe(true);
        expect(c.malformedStdoutLines).toEqual([]);
      } finally {
        await c.close();
      }
    },
    120000,
  );
});
