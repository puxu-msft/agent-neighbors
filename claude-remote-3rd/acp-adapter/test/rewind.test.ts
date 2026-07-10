import { describe, expect, it } from "bun:test";
import {
  buildMessageIndex,
  userUuidForMessageId,
  messageIdOf,
  userMessageText,
  type SessionMessage,
} from "../src/reducer/rewind.ts";

// gap-8 "record all the ids": the per-session MessageIndex records BOTH user and
// assistant ids → uuids from a persisted transcript (getSessionMessages), role-tagged,
// in order — so `resumeSessionAt` (assistant uuid) and a future `rewindFiles` (USER
// uuid) can each address by the ACP messageId a client saw.

const transcript = [
  { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
  {
    type: "assistant",
    uuid: "a1",
    message: { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "hello" }] },
  },
  { type: "system", uuid: "s1", message: { subtype: "init" } },
  { type: "user", uuid: "u2", message: { role: "user", content: "follow up" } },
] as unknown as SessionMessage[];

describe("message index (gap-8 record all ids)", () => {
  it("buildMessageIndex records user + assistant ids, skips system, preserves order", () => {
    const idx = buildMessageIndex(transcript);
    expect(idx.order.map((e) => e.acpMessageId)).toEqual(["u1", "msg_a1", "u2"]); // system skipped
    expect(idx.order.map((e) => e.role)).toEqual(["user", "assistant", "user"]);
    // assistant keyed by the `msg_…` id → its SDK uuid; user keyed by uuid → uuid.
    expect(idx.byAcpId.get("msg_a1")).toEqual({
      acpMessageId: "msg_a1",
      uuid: "a1",
      role: "assistant",
    });
    expect(idx.byAcpId.get("u1")).toEqual({ acpMessageId: "u1", uuid: "u1", role: "user" });
  });

  it("userUuidForMessageId resolves a USER uuid (for rewindFiles), not an assistant one", () => {
    const idx = buildMessageIndex(transcript);
    expect(userUuidForMessageId(idx, "u1")).toBe("u1");
    expect(userUuidForMessageId(idx, "msg_a1")).toBeUndefined(); // assistant id → not a user uuid
    expect(userUuidForMessageId(idx, "nope")).toBeUndefined();
  });

  it("messageIdOf keys assistant by the msg_ id, everything else by the SDK uuid", () => {
    expect(messageIdOf({ type: "assistant", uuid: "a1", message: { id: "msg_a1" } })).toBe(
      "msg_a1",
    );
    expect(messageIdOf({ type: "assistant", uuid: "a1", message: {} })).toBe("a1"); // no msg_ id → uuid
    expect(messageIdOf({ type: "user", uuid: "u1", message: {} })).toBe("u1");
  });

  it("userMessageText returns prompt text, undefined for a tool-result/assistant message", () => {
    const u = (content: unknown): SessionMessage =>
      ({ type: "user", uuid: "u", message: { content } }) as unknown as SessionMessage;
    expect(userMessageText(u("hi"))).toBe("hi");
    expect(
      userMessageText(
        u([
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ]),
      ),
    ).toBe("ab");
    expect(userMessageText(u(""))).toBeUndefined(); // empty prompt → no chunk
    expect(userMessageText(u([{ type: "tool_result" }]))).toBeUndefined();
    expect(
      userMessageText({ type: "assistant", uuid: "a", message: {} } as unknown as SessionMessage),
    ).toBeUndefined();
  });
});
