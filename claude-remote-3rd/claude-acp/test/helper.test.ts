import { describe, expect, it } from "bun:test";
import { collectUsage, decodeUsageMeta, renderUsage, summarizeTurn } from "../src/helper/usage.ts";
import { decodeEventMeta, decodeEventNotification, renderEvent } from "../src/helper/events.ts";
import { runReducer } from "./golden.ts";
import type { ClaudeUsageMeta } from "../src/meta-schema.ts";

// The reference helper is the CONCRETE CONSUMER of the _meta.claudeCode.usage
// enrichment — these tests prove the enrichment is rendered, not write-only.

describe("reference helper — decode", () => {
  it("returns undefined for frames without the enrichment", () => {
    expect(
      decodeUsageMeta({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hi" },
      }),
    ).toBeUndefined();
    expect(decodeUsageMeta(null)).toBeUndefined();
    expect(decodeUsageMeta({ _meta: { other: {} } })).toBeUndefined();
  });

  it("collects every usage enrichment across a turn's frames", () => {
    const frames = runReducer("simple-turn").frames;
    const usageFrameCount = frames.filter((f) => f.sessionUpdate === "usage_update").length;
    expect(collectUsage(frames)).toHaveLength(usageFrameCount);
  });
});

describe("reference helper — render", () => {
  it("renders a mid-stream usage as a stream line (tokens only)", () => {
    const mid: ClaudeUsageMeta = {
      final: false,
      model: "claude-opus-4-8",
      input_tokens: 1791,
      output_tokens: 4,
      cache_read_input_tokens: 24786,
      cache_creation_input_tokens: 0,
    };
    expect(renderUsage(mid)).toBe("usage(stream) in 1791 out 4 cache r24786/w0");
  });

  it("RENDERS cost + cache + per-model from a replayed turn (proves consumption)", () => {
    const rendered = summarizeTurn(runReducer("simple-turn").frames);
    expect(rendered).toBeDefined();
    // Cost the stock adapter drops, the cache split, and the per-model breakdown
    // are all present in the rendered line.
    expect(rendered).toContain("$0.021598");
    expect(rendered).toContain("cache r24786/w0");
    expect(rendered).toContain("claude-opus-4-8[1m]");
    expect(rendered).toContain("standard/global");
  });

  it("returns undefined when a turn has no final usage", () => {
    expect(summarizeTurn([{ sessionUpdate: "agent_message_chunk" }])).toBeUndefined();
  });

  it("renders robustly when a per-model entry is malformed (null / non-object)", () => {
    const meta: ClaudeUsageMeta = {
      final: true,
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      total_cost_usd: 0.5,
      perModel: { good: { costUSD: 0.5 }, broken: null as never, weird: "x" as never },
    };
    const line = renderUsage(meta);
    expect(line).toContain("good $0.5");
    expect(line).toContain("broken");
    expect(line).toContain("weird");
  });
});

describe("reference helper — events", () => {
  it("decodes a Tier-4 event off a frame's _meta.claudeCode.event", () => {
    expect(
      decodeEventMeta({ _meta: { claudeCode: { event: { kind: "notification", data: {} } } } })
        ?.kind,
    ).toBe("notification");
    expect(decodeEventMeta({ sessionUpdate: "agent_message_chunk" })).toBeUndefined();
    expect(decodeEventMeta(null)).toBeUndefined();
  });

  it("decodes a Tier-3 event off a `_claude/event` notification's params", () => {
    expect(
      decodeEventNotification({ sessionId: "s", event: { kind: "hook_started", data: {} } })?.kind,
    ).toBe("hook_started");
    expect(decodeEventNotification({ sessionId: "s" })).toBeUndefined();
    expect(decodeEventNotification(null)).toBeUndefined();
    expect(decodeEventNotification({ event: { data: {} } })).toBeUndefined(); // no kind
  });

  it("renders an event label", () => {
    expect(renderEvent({ kind: "api_retry", data: { attempt: 2 } })).toBe("event(api_retry)");
  });
});
