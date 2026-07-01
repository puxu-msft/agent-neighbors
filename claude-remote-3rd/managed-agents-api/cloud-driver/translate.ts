import type { ClaudeLine, PartialMaEvent, InboundEvent } from "../core/types";

/** Map one claude stream-json line to zero+ MA events (pre-stamp). Pure. */
export function claudeToMa(line: ClaudeLine): PartialMaEvent[] {
  switch (line.type) {
    case "assistant": {
      const blocks: any[] = line.message?.content ?? [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "text") out.push({ type: "agent.message", content: [{ type: "text", text: b.text }] });
        else if (b.type === "tool_use")
          // Oracle field names {id, name, input} (events.d.ts BetaManagedAgentsAgentToolUseEvent).
          // `id` carries the claude block id (toolu_…); the Session remaps it to the stamped event id.
          // Content-block shape verified against real Anthropic-Messages traffic (P2-11): {id:"toolu_…",
          // name, input}. (This reads the CLI stream-json message.content[]; the CLI wraps a verbatim
          // Anthropic message — envelope confirmed for text, tool envelope inferred; see design §9.)
          out.push({ type: "agent.tool_use", id: b.id, name: b.name, input: b.input });
        else if (b.type === "thinking") out.push({ type: "agent.thinking", thinking: b.thinking }); // real block {type,thinking,signature}; signature ignored (P2-11 shape-verified; §9)
      }
      return out;
    }
    case "user": {
      const blocks: any[] = Array.isArray(line.message?.content) ? line.message.content : [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "tool_result")
          // Oracle requires content as a block array (events.d.ts). Shape-verified against real
          // Anthropic-Messages traffic (P2-11; CLI-wire envelope inferred, see design §9): `content`
          // is a bare string OR an already-a-block array, and `is_error` is true/false/null/absent —
          // normalize the string, pass the array, coerce is_error.
          out.push({ type: "agent.tool_result", tool_use_id: b.tool_use_id, content: toContentBlocks(b.content), is_error: !!b.is_error });
      }
      return out;
    }
    case "result": {
      if (line.is_error)
        return [
          { type: "session.error", message: String(line.result ?? "error") },
          { type: "session.status_terminated" },
        ];
      return [{ type: "session.status_idle", stop_reason: { type: "end_turn" } }];
    }
    default:
      return [];
  }
}

/** Normalize claude tool_result content (a bare string or a block array) to the oracle's block-array shape. */
function toContentBlocks(content: unknown): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

/** Extract plain text from MA content (string or block-array). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
  return "";
}

/** Map an inbound MA event to a claude stdin stream-json line (or null if handled out-of-band). */
export function maToClaudeStdin(event: InboundEvent): string | null {
  if (event.type === "user.message") {
    const content = textOf(event.content);
    return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
  }
  // Everything else (user.interrupt, user.tool_confirmation, user.custom_tool_result) is handled
  // out-of-band by the Session (interrupt → SIGINT; confirmations → control_response), not stdin user lines.
  return null;
}
