import { fileURLToPath } from "node:url";
import { writeFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TestAcpClient } from "./acp-client.ts";

// Gate B — Form C, the 3-deep local stack, end to end, staged cheap→expensive:
//
//   editor (TestAcpClient) --ACP/stdio--> acp-adapter (MANAGED-AGENTS backend)
//     --/v1/sessions + SSE--> managed-agents-api --stream-json + control--> claude
//
// This is the FREE full-stack Managed-Agents integration `bun test` never ran before: it was gated
// behind the manual `scenarios/ma-e2e.mjs` scenario, so CI exercised the driver-unit stub (stub-ma)
// but never the real 3-deep integration — the very seam the deferred Form C plan could never cover
// (and that would have caught the managed-agents-api permission gap). Promoted here so the free half
// always runs.
//
//   Stage 1 (FREE, always)   — the deterministic tool+permission turn through a REAL in-process
//                              managed-agents-api (buildServer + Bun.serve) with the deterministic
//                              fake-claude-tool oracle standing in for claude. Drives the full
//                              can_use_tool → session/request_permission → tool_result wire.
//   Stage 2 (BILLED, opt-in) — one real-claude turn (a Write out of cwd → a real permission gate)
//                              plus a custom-tool round-trip (editor_read_file → fs/read_text_file
//                              back over ACP). Runs only under RC_E2E_BILL=1 (spends credits);
//                              otherwise skipped, never a silent pass.
//
// `bun test` runs stage 1 (free, ~1s). `RC_E2E_BILL=1 bun test test/ma-e2e.test.ts` adds stage 2.
//
// managed-agents-api is a SIBLING package whose source uses extensionless (`bundler`-resolution)
// relative imports; a static `import` here would drag its whole source tree into acp-adapter's
// stricter `nodenext` tsc and flood typecheck errors (this is exactly why the scenario stayed an
// untyped `.mjs`). A variable-specifier dynamic `import()` keeps `tsc` from following it while bun
// resolves it at runtime relative to THIS file — the barrier that lets the integration live under
// `bun test` at all.

interface MaApp {
  fetch: (req: Request) => Response | Promise<Response>;
}
type BuildServer = (opts: { claudeArgv: string[]; salt?: string }) => MaApp;

const MA_SERVER_SPEC = "../../managed-agents-api/routes/server.ts";
const MA_ARGV_SPEC = "../../managed-agents-api/core/argv.ts";
const { buildServer } = (await import(MA_SERVER_SPEC)) as { buildServer: BuildServer };
const { DEFAULT_ARGV } = (await import(MA_ARGV_SPEC)) as { DEFAULT_ARGV: string[] };

const AGENT_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const FAKE_TOOL = fileURLToPath(
  new URL("../../managed-agents-api/test/fixtures/fake-claude-tool.mjs", import.meta.url),
);
const BILL = process.env.RC_E2E_BILL === "1";

interface Booted {
  base: string;
  stop: () => void;
}

/** Boot a real in-process managed-agents-api over an ephemeral port. `claudeArgv` picks the worker
 *  claude binds (the deterministic fake, or the real `claude` for the billed stage). */
function bootMa(claudeArgv: string[], salt: string): Booted {
  const app = buildServer({ claudeArgv, salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { base: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}

/** A TestAcpClient wired to spawn `src/index.ts` against the managed-agents backend at `base`,
 *  auto-approving permission prompts with the "allow" (allow_once) option. */
function client(base: string, namespace: string): TestAcpClient {
  const c = new TestAcpClient({
    command: process.execPath, // bun (ship runtime)
    args: [AGENT_ENTRY],
    env: {
      CLAUDE_ACP_BACKEND: "managed-agents",
      CLAUDE_ACP_MA_BASE_URL: base,
      CLAUDE_ACP_API_KEY: "sk-e2e",
      CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: namespace,
    },
    onPermission: () => ({ outcome: "selected", optionId: "allow" }),
  });
  c.start();
  return c;
}

// ---------------------------------------------------------------------------
// Stage 1 — deterministic Form C tool+permission turn through the real 3-deep stack (FREE). The fake
// speaks the REAL can_use_tool control protocol and BLOCKS on its tool until it receives the matching
// control_response, so end_turn only resolves once the permission round-trip actually completed. The
// fake also echoes the received behavior back in its tool_result (`confirmed:<behavior>`) — an
// INDEPENDENT ORACLE that the "allow" decision we returned genuinely propagated editor → adapter →
// MA → claude and the tool_result came back, not merely that a permission frame appeared.
// ---------------------------------------------------------------------------
describe("Gate B / stage 1 — Form C 3-deep stack, deterministic tool turn (free)", () => {
  let ma: Booted;
  let c: TestAcpClient;
  beforeEach(() => {
    ma = bootMa(["node", FAKE_TOOL], "gateb-free");
    c = client(ma.base, "test-gateb-free");
  });
  afterEach(async () => {
    await c.close();
    ma.stop();
  });

  it("completes initialize + newSession over the managed-agents backend", async () => {
    const init = await c.initialize();
    expect(init.protocolVersion).toBe(1);
    const { sessionId } = await c.newSession({ cwd: process.cwd() });
    expect(typeof sessionId).toBe("string");
  });

  it("drives a tool turn: session/request_permission fires once → tool_call completes with the allow decision → end_turn, no stdout pollution", async () => {
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: process.cwd() });
    const res = await c.prompt({ sessionId, prompt: [{ type: "text", text: "USE_TOOL" }] });

    // The fake gates its tool once and only emits its terminal `result` AFTER the control_response,
    // so end_turn is itself proof the round-trip closed.
    expect(res.stopReason).toBe("end_turn");

    // The deterministic fake gates EXACTLY once for its single Write.
    const permReqs = c.agentRequests.filter((r) => r.method === "session/request_permission");
    expect(permReqs.length).toBe(1);

    // The permission request carried the fake's real tool_use, surfaced faithfully across every seam
    // (not a synthesized placeholder): the Write's declared input reached the editor.
    const perm = permReqs[0]!.params as {
      toolCall?: { title?: string; rawInput?: { file_path?: string } };
    };
    expect(perm.toolCall?.title).toContain("Write");
    expect(perm.toolCall?.rawInput?.file_path).toBe("/tmp/a");

    // A tool_call update surfaced to the editor (pending), then a tool_call_update reached the
    // terminal `completed` status carrying the fake's echoed `confirmed:allow` — the independent
    // oracle that our allow decision propagated all the way to claude and the tool_result returned.
    expect(c.updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
    const completed = c.updates.find(
      (u) => u.sessionUpdate === "tool_call_update" && u.params.status === "completed",
    );
    expect(completed).toBeDefined();
    expect(JSON.stringify(completed!.params)).toContain("confirmed:allow");

    // index.ts redirects console.* to stderr; the NDJSON stdout channel must stay clean.
    expect(c.malformedStdoutLines).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Stage 2 — one REAL-claude turn + a custom-tool round-trip through the real bin (BILLED, opt-in).
// Confirms the same 3-deep wire against real inference: (1) a Write to a path OUTSIDE cwd forces a
// real permission gate (auto-allowed) and a real tool_call; (2) claude calls the client-provided
// `editor_read_file` custom tool, which routes back over ACP to TestAcpClient's real fs handler
// (fs/read_text_file). Skipped unless RC_E2E_BILL=1 (spends credits); a skip is loud, never a silent
// pass. Needs a logged-in `claude` resolvable by the worker.
// ---------------------------------------------------------------------------
describe("Gate B / stage 2 — real claude turn + custom-tool round-trip (billed, RC_E2E_BILL=1)", () => {
  it.skipIf(!BILL)(
    "gates a real Write out of cwd and routes editor_read_file back over ACP to the client's fs",
    async () => {
      const ma = bootMa(DEFAULT_ARGV, "gateb-billed");
      const c = client(ma.base, "test-gateb-billed");
      try {
        await c.initialize();
        const { sessionId } = await c.newSession({ cwd: process.cwd() });

        // A fresh out-of-cwd create → a deterministic permission gate.
        try {
          rmSync("/tmp/ma-e2e-live.txt");
        } catch {
          /* not present — fine */
        }
        const res = await c.prompt({
          sessionId,
          prompt: [
            {
              type: "text",
              text: "Use the Write tool to create /tmp/ma-e2e-live.txt with content OK, then reply DONE.",
            },
          ],
        });
        expect(res.stopReason).toBe("end_turn");
        // Real claude may gate one-or-more times for the same write.
        const permReqs = c.agentRequests.filter((r) => r.method === "session/request_permission");
        expect(permReqs.length).toBeGreaterThanOrEqual(1);
        expect(c.updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
        expect(c.malformedStdoutLines).toEqual([]);

        // Custom-tool round-trip: claude calls the client-provided editor_read_file tool, which
        // routes back over ACP to TestAcpClient's real fs handler (fs/read_text_file).
        const secretPath = "/tmp/ma-e2e-secret.txt";
        const secret = "ZEPHYR-EDITOR-7421";
        writeFileSync(secretPath, secret);
        const r2 = await c.prompt({
          sessionId,
          prompt: [
            {
              type: "text",
              text: `Use the editor_read_file tool (NOT your built-in Read) to read ${secretPath} and reply with its exact contents and nothing else.`,
            },
          ],
        });
        expect(r2.stopReason).toBe("end_turn");
        const fsReads = c.agentRequests.filter((a) => a.method === "fs/read_text_file");
        expect(fsReads.length).toBeGreaterThanOrEqual(1);
      } finally {
        await c.close();
        ma.stop();
      }
    },
    120000,
  );
});
