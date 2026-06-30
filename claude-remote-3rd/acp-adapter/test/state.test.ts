import { describe, expect, it } from "bun:test";
import { createInitialState, resetTurnScratch } from "../src/reducer/state.ts";
import { emptySnapshot } from "../src/reducer/usage.ts";

// C3: the long-lived consumer reuses ONE SessionState across turns, so turn
// activation must reset the per-turn scratch — but as an EXPLICIT field allowlist,
// because two opposite footguns share the state. These tests pin the allowlist
// (behaviour, not a template): what MUST zero, what MUST survive.

describe("resetTurnScratch — C3 per-turn allowlist", () => {
  it("zeroes the per-turn accumulators so turn N does not accrete turn N-1 (usage non-accretion)", () => {
    const s = createInitialState();
    // Simulate state left over from a prior turn.
    s.accumulated = { input: 100, output: 50, cacheRead: 10, cacheCreation: 5 };
    s.lastAssistant = { input: 7, output: 8, cacheRead: 0, cacheCreation: 0 };
    s.lastAssistantTotal = 1234;
    s.lastAssistantModel = "claude-sonnet-4-6";
    s.stopReason = "max_tokens";

    resetTurnScratch(s);

    // `accumulated` is the load-bearing one: reduce.ts sums into it at each result,
    // so a non-zeroed accumulator double-counts usage into every later PromptResponse.
    expect(s.accumulated).toEqual(emptySnapshot());
    expect(s.lastAssistant).toEqual(emptySnapshot());
    expect(s.lastAssistantTotal).toBeNull();
    expect(s.lastAssistantModel).toBeUndefined();
    expect(s.stopReason).toBe("end_turn");
  });

  it("preserves mid-message + cross-turn fields (MUST-NOT / NEVER reset)", () => {
    const s = createInitialState();
    // mid-message echo scratch (MUST NOT reset — else a content_block straddling the
    // turn boundary drops blocks → duplicate consolidated text):
    s.streamedBlocks = [{ index: 0, type: "text", text: "mid-message" }];
    s.currentStreamMessageId = "msg_live";
    // cross-turn accumulators (NEVER reset):
    s.messageIdToUuid.set("m1", "uuid-1");
    s.toolUseCache.set("t1", { name: "Bash", input: { cmd: "ls" } });
    s.subagentParents.set("p1", { agentType: "explorer" });
    s.contextWindowSize = 1_000_000;
    s.cwd = "/work";

    resetTurnScratch(s);

    expect(s.streamedBlocks).toEqual([{ index: 0, type: "text", text: "mid-message" }]);
    expect(s.currentStreamMessageId).toBe("msg_live");
    expect(s.messageIdToUuid.get("m1")).toBe("uuid-1");
    expect(s.toolUseCache.get("t1")?.name).toBe("Bash");
    expect(s.subagentParents.get("p1")?.agentType).toBe("explorer");
    expect(s.contextWindowSize).toBe(1_000_000);
    expect(s.cwd).toBe("/work");
  });

  it("leaves the reset subset equal to a fresh state (single source of truth for the defaults)", () => {
    const s = createInitialState();
    resetTurnScratch(s); // on a fresh state, a no-op for the reset subset
    const fresh = createInitialState();
    expect(s.accumulated).toEqual(fresh.accumulated);
    expect(s.lastAssistant).toEqual(fresh.lastAssistant);
    expect(s.lastAssistantTotal).toBe(fresh.lastAssistantTotal);
    expect(s.lastAssistantModel).toBe(fresh.lastAssistantModel);
    expect(s.stopReason).toBe(fresh.stopReason);
  });

  it("keeps the preserved Map/array fields as the SAME references (guards a future field being wrongly re-inited)", () => {
    const s = createInitialState();
    const refs = {
      streamedBlocks: s.streamedBlocks,
      toolUseCache: s.toolUseCache,
      subagentParents: s.subagentParents,
      messageIdToUuid: s.messageIdToUuid,
    };
    resetTurnScratch(s);
    // A stray reset of any of these (e.g. `= new Map()`) would swap the reference.
    expect(s.streamedBlocks).toBe(refs.streamedBlocks);
    expect(s.toolUseCache).toBe(refs.toolUseCache);
    expect(s.subagentParents).toBe(refs.subagentParents);
    expect(s.messageIdToUuid).toBe(refs.messageIdToUuid);
  });
});
