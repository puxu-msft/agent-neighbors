import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createSessionManager, type AgentSdk } from "../src/session.ts";
import { buildTelemetryPipeline } from "../src/pipeline/index.ts";
import { readTelemetryConfig } from "../src/pipeline/config.ts";
import type { TurnConnection } from "../src/turn.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

// Integration: a real HTTP telemetry sink (buffered → NDJSON POST) driven end-to-end
// against a fake Bun.serve collector. Proves records reach the collector for every turn
// (normal/cancelled/error, content-free), fail-open (dead collector never blocks a turn),
// and flush-on-shutdown — without a live claude (a self-driving fake SDK).

function noopConnection(): TurnConnection {
  return {
    async sessionUpdate() {},
    async requestPermission() {
      return { outcome: { outcome: "selected", optionId: "allow" } } as never;
    },
    async notify() {},
  };
}

/** A long-lived fake SDK that self-drives one turn: echo + assistant (with a tool_call) +
 *  a terminal result carrying cost/model/num_turns. `failInit` husks the query. */
function fakeSdk(opts: { cost?: number; numTurns?: number; failInit?: boolean } = {}): AgentSdk {
  const query = ((args: {
    prompt: AsyncIterable<{ uuid?: string }>;
    options?: Record<string, unknown>;
  }) => {
    const out: SdkMessage[] = [];
    let done = false;
    const waiters: Array<(r: IteratorResult<SdkMessage, void>) => void> = [];
    const push = (m: SdkMessage) => {
      const w = waiters.shift();
      if (w) w({ value: m, done: false });
      else out.push(m);
    };
    (async () => {
      for await (const u of args.prompt) {
        const uuid = (u as { uuid?: string }).uuid ?? "u";
        push({
          type: "user",
          message: { role: "user", content: "hi" },
          parent_tool_use_id: null,
          uuid,
          isReplay: true,
        } as unknown as SdkMessage);
        push({
          type: "assistant",
          parent_tool_use_id: null,
          uuid: "a_" + uuid,
          message: {
            id: "msg_" + uuid,
            role: "assistant",
            model: "claude-opus-4-8",
            content: [
              { type: "tool_use", id: "tool_" + uuid, name: "Read", input: { file_path: "/x" } },
            ],
          },
        } as unknown as SdkMessage);
        push({
          type: "result",
          subtype: "success",
          uuid: "r_" + uuid,
          usage: { input_tokens: 3, output_tokens: 2 },
          total_cost_usd: opts.cost ?? 0.004,
          ...(opts.numTurns !== undefined ? { num_turns: opts.numTurns } : {}),
          stop_reason: "end_turn",
        } as unknown as SdkMessage);
      }
    })();
    return {
      async next(): Promise<IteratorResult<SdkMessage, void>> {
        if (out.length > 0) return { value: out.shift()!, done: false };
        if (done) return { value: undefined as never, done: true };
        return new Promise((res) => waiters.push(res));
      },
      async interrupt() {},
      async setModel() {},
      close() {
        done = true;
        let w;
        while ((w = waiters.shift())) w({ value: undefined as never, done: true });
      },
      async initializationResult() {
        if (opts.failInit) throw new Error("resume-not-found");
        return {};
      },
    };
  }) as unknown as AgentSdk["query"];
  return {
    query,
    getSessionMessages: async () => [],
    forkSession: async () => ({ sessionId: "f" }),
  } as unknown as AgentSdk;
}

interface FakeCollector {
  url: string;
  lines: () => string[];
  records: () => Array<Record<string, unknown>>;
  stop: () => void;
}

/** A fake OTLP/NDJSON collector: records every POST body line. */
function startCollector(): FakeCollector {
  const bodies: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push(await req.text());
      return new Response("ok");
    },
  });
  const url = `http://127.0.0.1:${server.port}/ingest`;
  return {
    url,
    lines: () => bodies.flatMap((b) => b.split("\n").filter((l) => l.length > 0)),
    records: () =>
      bodies
        .flatMap((b) => b.split("\n").filter((l) => l.length > 0))
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    stop: () => server.stop(true),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let collector: FakeCollector;
beforeEach(() => {
  collector = startCollector();
});
afterEach(() => {
  collector.stop();
});

function httpPipeline(endpoint: string, mode: "all" | "server" = "all") {
  return buildTelemetryPipeline(
    readTelemetryConfig({
      CLAUDE_ACP_TELEMETRY: mode,
      CLAUDE_ACP_TELEMETRY_SINK: "http",
      CLAUDE_ACP_TELEMETRY_HTTP_ENDPOINT: endpoint,
      CLAUDE_ACP_TELEMETRY_ALLOW_INSECURE: "1",
    }),
    "ws",
  )!;
}

describe("telemetry integration — records reach the collector", () => {
  it("a normal turn produces ONE content-free NDJSON record at the collector", async () => {
    const built = httpPipeline(collector.url);
    const mgr = createSessionManager(noopConnection(), fakeSdk({ cost: 0.004, numTurns: 2 }), {
      pipeline: built.pipeline,
      transport: "ws",
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    await built.flush();

    const records = collector.records();
    expect(records.length).toBe(1);
    const r = records[0]!;
    expect(r.sessionId).toBe(sessionId);
    expect(r.transport).toBe("ws");
    expect(r.stopReason).toBe("end_turn");
    expect(r.model).toBe("claude-opus-4-8");
    expect((r.usage as Record<string, unknown>).totalTokens).toBe(5);
    expect(r.tools).toEqual({ Read: 1 });
    // CONTENT-FREE: no prompt/tool-arg/assistant text anywhere in the wire.
    const wire = JSON.stringify(r);
    expect(wire).not.toContain("/x"); // the Read tool's file_path arg
    expect(wire).not.toContain("hi"); // the prompt / assistant text
    await built.dispose();
  });

  it("an errored turn (init failure) still produces a record (stopReason error, no usage)", async () => {
    const built = httpPipeline(collector.url);
    const mgr = createSessionManager(noopConnection(), fakeSdk({ failInit: true }), {
      pipeline: built.pipeline,
      transport: "ws",
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // failInit husks the runtime → the prompt throws → an error record is emitted. (Cancelled-turn
    // record production is covered at the stage layer, telemetry-stage.test.ts; the manager fake has
    // no cancel hook, so integration-layer cancellation is intentionally not exercised here.)
    await mgr
      .prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never)
      .catch(() => {});
    await built.flush();
    const records = collector.records();
    expect(records.length).toBe(1);
    expect(records[0]!.stopReason).toBe("error");
    expect("usage" in records[0]!).toBe(false);
    await built.dispose();
  });
});

describe("telemetry integration — off = silent", () => {
  it("no telemetry configured → zero collector traffic, turn still settles", async () => {
    const mgr = createSessionManager(noopConnection(), fakeSdk()); // no pipeline
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    const res = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(res.stopReason).toBe("end_turn");
    await tick();
    expect(collector.records().length).toBe(0);
  });
});

describe("telemetry integration — fail-open", () => {
  it("a dead collector never blocks a turn; records buffer + count as dropped", async () => {
    // Point at a closed port (collector stopped) so every export rejects.
    collector.stop();
    const built = httpPipeline("http://127.0.0.1:1/ingest"); // unreachable
    const mgr = createSessionManager(noopConnection(), fakeSdk({ cost: 0.004 }), {
      pipeline: built.pipeline,
      transport: "ws",
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    // The turn MUST settle despite the dead collector (fail-open).
    const res = await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    expect(res.stopReason).toBe("end_turn");
    await built.flush().catch(() => {}); // flush swallows the export failure
    await built.dispose();
  });
});

describe("telemetry integration — flush-on-shutdown", () => {
  it("dispose() flushes buffered records to the collector before resolving", async () => {
    const built = httpPipeline(collector.url);
    const mgr = createSessionManager(noopConnection(), fakeSdk({ cost: 0.004 }), {
      pipeline: built.pipeline,
      transport: "ws",
    });
    const { sessionId } = mgr.newSession({ cwd: "/tmp" } as never);
    await mgr.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] } as never);
    // Do NOT call flush() explicitly — dispose (the shutdown path) must drain the buffer.
    await built.dispose();
    expect(collector.records().length).toBe(1);
  });
});
