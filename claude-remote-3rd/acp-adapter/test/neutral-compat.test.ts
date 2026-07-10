import { describe, expect, it } from "bun:test";
import { runReducer } from "./golden.ts";
import { createInitialState } from "../src/reducer/state.ts";
import { reduce } from "../src/reducer/reduce.ts";
import type { SdkMessage } from "../src/reducer/types.ts";

// NEUTRAL-CLIENT COMPATIBILITY (Stage 8). A neutral ACP client (e.g. Zed) has
// ZERO _meta awareness: it reads only standard ACP fields and ignores every
// `_meta`. We simulate that by STRIPPING `_meta` from every frame the agent
// emits and asserting the result is still coherent, complete standard ACP — so
// the recovered fidelity is purely additive and never load-bearing for a neutral
// client. (We cannot drive the Zed GUI here; this proves the contract Zed relies
// on. See README "Neutral-client compatibility" for the Zed setup.)

function stripMeta(frame: Record<string, unknown>): Record<string, unknown> {
  const { _meta, ...rest } = frame;
  void _meta;
  return rest;
}

/** A neutral client's view of a usage_update / chunk / tool frame — the native fields only. */
function assertCoherentNeutralFrame(frame: Record<string, unknown>): void {
  const su = frame.sessionUpdate as string;
  switch (su) {
    case "usage_update":
      expect(typeof frame.used).toBe("number");
      expect(typeof frame.size).toBe("number");
      break;
    case "agent_message_chunk":
    case "agent_thought_chunk":
      expect((frame.content as { type?: string; text?: unknown }).type).toBe("text");
      expect(typeof (frame.content as { text?: unknown }).text).toBe("string");
      break;
    case "tool_call":
      expect(typeof frame.toolCallId).toBe("string");
      expect(typeof frame.title).toBe("string");
      expect(typeof frame.kind).toBe("string");
      break;
    case "tool_call_update":
      expect(typeof frame.toolCallId).toBe("string");
      break;
    default:
      throw new Error(`unexpected neutral frame: ${su}`);
  }
}

describe("neutral-client compatibility (zero _meta awareness)", () => {
  for (const name of ["simple-turn", "tool-turn", "fetch-turn", "subagent-turn"]) {
    it(`${name}: every frame stays coherent standard ACP after stripping _meta`, () => {
      const { frames } = runReducer(name);
      for (const frame of frames) {
        assertCoherentNeutralFrame(stripMeta(frame));
      }
      // Sanity: the turn produced the standard frame kinds a neutral client renders.
      const kinds = new Set(frames.map((f) => f.sessionUpdate));
      expect(kinds.has("usage_update")).toBe(true);
      expect(kinds.has("agent_message_chunk")).toBe(true);
    });
  }

  it("a Tier-4 event chunk stays meaningful after stripping _meta (the warning is in native text)", () => {
    // The riskiest frame for neutral compat: an event whose structured payload
    // lives in _meta. Stripping _meta must still leave a coherent chat line whose
    // text carries the user-facing meaning (here, the data-loss warning).
    const out = reduce(createInitialState(), {
      type: "system",
      subtype: "mirror_error",
      uuid: "u",
      session_id: "s",
    } as SdkMessage);
    const frame = out.frames[0] as Record<string, unknown>;
    const stripped = stripMeta(frame);
    assertCoherentNeutralFrame(stripped);
    expect((stripped.content as { text: string }).text).toContain("history"); // the warning survives
    expect(stripped._meta).toBeUndefined(); // the structured event is gone for a neutral client
  });

  it("structured content blocks (image / resource) survive _meta stripping with the rawOutput floor", () => {
    // Stage 3.2: the native image/resource ContentBlocks are STANDARD ACP (not
    // _meta), so a zero-_meta client still renders them; and even a client that
    // can't render a given block reads the result from the rawOutput floor.
    const imageFrame = runReducer("read-image").frames.find(
      (f) =>
        f.sessionUpdate === "tool_call_update" &&
        Array.isArray(f.content) &&
        (f.content as Array<{ content?: { type?: string } }>).some(
          (b) => b.content?.type === "image",
        ),
    );
    expect(imageFrame).toBeDefined();
    const strippedImage = stripMeta(imageFrame!);
    expect(strippedImage._meta).toBeUndefined();
    expect(
      (strippedImage.content as Array<{ content: { type: string } }>).some(
        (b) => b.content.type === "image",
      ),
    ).toBe(true);
    expect(strippedImage.rawOutput).toBeDefined(); // floor present

    const resourceFrame = runReducer("fetch-turn").frames.find(
      (f) =>
        f.sessionUpdate === "tool_call_update" &&
        Array.isArray(f.content) &&
        (f.content as Array<{ content?: { type?: string } }>).some(
          (b) => b.content?.type === "resource",
        ),
    );
    expect(resourceFrame).toBeDefined();
    const strippedResource = stripMeta(resourceFrame!);
    expect(
      (strippedResource.content as Array<{ content: { type: string } }>).some(
        (b) => b.content.type === "resource",
      ),
    ).toBe(true);
    // the rawOutput floor is the stock text — a neutral client that can't render a
    // `resource` still reads the page content from here.
    expect(typeof strippedResource.rawOutput).toBe("string");
  });

  it("the subagent tag is additive _meta — stripping it leaves a coherent tool_call (gap 5)", () => {
    const { frames } = runReducer("subagent-turn");
    const bash = frames.find(
      (f) =>
        f.sessionUpdate === "tool_call" &&
        (f._meta as { claudeCode?: { toolName?: string } } | undefined)?.claudeCode?.toolName ===
          "Bash",
    );
    expect(bash).toBeDefined();
    expect(
      (bash!._meta as { claudeCode?: { subagent?: unknown } }).claudeCode?.subagent,
    ).toBeDefined(); // tag present before stripping
    expect((bash as Record<string, unknown>).subagent).toBeUndefined(); // tag is NOT a top-level field
    const stripped = stripMeta(bash!);
    assertCoherentNeutralFrame(stripped);
    expect(stripped._meta).toBeUndefined(); // subagent grouping gone for a neutral client
  });

  it("the neutral PromptResponse usage carries the standard token fields", () => {
    const { settle } = runReducer("tool-turn");
    expect(settle).toBeDefined();
    for (const key of [
      "inputTokens",
      "outputTokens",
      "cachedReadTokens",
      "cachedWriteTokens",
      "totalTokens",
    ]) {
      expect(typeof (settle!.usage as unknown as Record<string, unknown>)[key]).toBe("number");
    }
  });

  it("Tier-3 events never reach the session/update stream a neutral client reads", () => {
    // (events ride a separate `_claude/event` notification; a neutral client
    // ignores unknown methods — so the session/update stream is event-free here.)
    for (const name of ["simple-turn", "tool-turn", "fetch-turn"]) {
      expect(runReducer(name).events).toEqual([]);
    }
  });
});
