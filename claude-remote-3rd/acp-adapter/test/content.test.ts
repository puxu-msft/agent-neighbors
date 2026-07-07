import { describe, expect, it } from "bun:test";
import { loadSdkMessages, runReducer } from "./golden.ts";
import { contentResultText, decodeContentMeta } from "../src/helper/content.ts";

// Stage 3.1 — structured tool-result content (gap 11). The SDK delivers a
// per-tool structured `tool_use_result` (here WebFetchOutput) that the stock
// adapter drops; the fork passes it through losslessly under
// _meta.claudeCode.content while keeping the flattened rawOutput as the neutral
// floor. Grounded in the real fetch-turn capture.

function completedToolUpdate(name: string): Record<string, unknown> {
  const completed = runReducer(name).frames.find(
    (f) => f.sessionUpdate === "tool_call_update" && f.status === "completed",
  );
  if (!completed) {
    throw new Error(`no completed tool_call_update in ${name}`);
  }
  return completed;
}

function rawToolUseResult(name: string): unknown {
  const userMsg = loadSdkMessages(name).find(
    (m) => m.type === "user" && (m as { tool_use_result?: unknown }).tool_use_result !== undefined,
  );
  return (userMsg as { tool_use_result?: unknown } | undefined)?.tool_use_result;
}

describe("structured content (gap 11) — fetch-turn", () => {
  it("passes the structured tool_use_result through losslessly under _meta.claudeCode.content", () => {
    const completed = completedToolUpdate("fetch-turn");
    const content = decodeContentMeta(completed);
    expect(content?.tool).toBe("WebFetch");
    // Lossless: the recovered structured result equals the raw SDK tool_use_result.
    expect(content?.result).toEqual(rawToolUseResult("fetch-turn") as never);
    // The structured fields the stock flattens away are all present.
    const result = content?.result as { url?: string; code?: number; bytes?: number };
    expect(result.url).toBe("https://agentclientprotocol.com");
    expect(result.code).toBe(200);
    expect(result.bytes).toBe(2451);
  });

  it("keeps the native rawOutput (the neutral floor) — the flattened text", () => {
    const completed = completedToolUpdate("fetch-turn");
    expect(typeof completed.rawOutput).toBe("string");
    expect(completed.rawOutput as string).toContain("Agent Client Protocol");
  });

  it("the reference helper extracts the result body from the structured content", () => {
    const content = decodeContentMeta(completedToolUpdate("fetch-turn"))!;
    expect(contentResultText(content)).toContain("Agent Client Protocol");
  });

  it("contentResultText handles Bash stdout and missing bodies", () => {
    expect(contentResultText({ tool: "Bash", result: { stdout: "hello\n" } })).toBe("hello\n");
    expect(contentResultText({ tool: "X", result: {} })).toBeUndefined();
    expect(contentResultText({ tool: "X", result: null })).toBeUndefined();
    expect(contentResultText({ tool: "X", result: 42 })).toBeUndefined();
  });

  it("a tool_result with no structured tool_use_result carries no content meta", () => {
    // tool-turn's Write does have a tool_use_result (FileWriteOutput), so use a
    // synthetic check: decode on a frame without _meta.claudeCode.content.
    expect(
      decodeContentMeta({ sessionUpdate: "tool_call_update", toolCallId: "x" }),
    ).toBeUndefined();
    expect(decodeContentMeta(null)).toBeUndefined();
  });
});

describe("is_error fencing — real-wire golden (captured on claude 2.1.186)", () => {
  // A real failing-tool turn captured via scenarios/enrichment-smoke.ts (a Read of a
  // nonexistent path → is_error:true). Confirms our reducer fences the error text in
  // plain ``` on the REAL wire (parity with the stock), closing the "no fixture" caveat
  // for is_error. (sdk-only fixture: no stock .acp.json oracle — is_error is parity, so
  // the assertion is the fenced shape directly.)
  it("a real failing-tool turn: the failed tool_call_update text is plain ```-fenced", () => {
    const run = runReducer("is-error");
    const failed = run.frames.filter(
      (f) => f.sessionUpdate === "tool_call_update" && f.status === "failed",
    );
    expect(failed.length).toBeGreaterThan(0);
    const block = (failed[0] as { content?: Array<{ content?: { type?: string; text?: string } }> })
      .content?.[0]?.content;
    expect(block?.type).toBe("text");
    expect(block?.text?.startsWith("```\n")).toBe(true);
    expect(block?.text?.endsWith("\n```")).toBe(true);
  });
});
