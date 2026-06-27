import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TestAcpClient } from "./acp-client.ts";

// End-to-end smoke test of the stdio agent: spawn the real entrypoint as a
// subprocess under the SHIP RUNTIME (Bun — `process.execPath` is the bun binary
// when running under `bun test`) and complete an ACP `initialize` handshake over
// actual stdin/stdout pipes.
//
// This is the one test that exercises the real transport on the real runtime, so
// it is also the guard against STDOUT POLLUTION: index.ts redirects console.* to
// stderr so the NDJSON channel stays clean. The hand-rolled client records any
// non-JSON stdout line; we assert there are none.

const AGENT_ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));

describe("stdio agent smoke", () => {
  let client: TestAcpClient;

  beforeEach(() => {
    client = new TestAcpClient({
      command: process.execPath,
      args: [AGENT_ENTRY],
      env: { CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE: "test-acp-stage0-smoke" },
    });
    client.start();
  });

  afterEach(async () => {
    await client.close();
  });

  it("completes the ACP initialize handshake over stdio", async () => {
    const result = await client.initialize();
    expect(result.protocolVersion).toBe(1);
    expect(result.agentInfo).toMatchObject({ name: expect.any(String) });
  });

  it("does not pollute stdout with non-JSON output", async () => {
    await client.initialize();
    expect(client.malformedStdoutLines).toEqual([]);
  });

  it("creates a session", async () => {
    await client.initialize();
    const session = await client.newSession({ cwd: process.cwd() });
    expect(typeof session.sessionId).toBe("string");
  });
});
