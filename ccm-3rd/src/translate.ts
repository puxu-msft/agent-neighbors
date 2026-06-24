import type { ClaudeLine, PartialMaEvent, InboundEvent } from "./types";

/** Map one claude stream-json line to zero+ MA events (pre-stamp). Pure. */
export function claudeToMa(line: ClaudeLine): PartialMaEvent[] {
  switch (line.type) {
    case "assistant": {
      const blocks: any[] = line.message?.content ?? [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "text") out.push({ type: "agent.message", text: b.text });
        else if (b.type === "tool_use")
          out.push({ type: "agent.tool_use", tool_use_id: b.id, tool_name: b.name, input: b.input });
        else if (b.type === "thinking") out.push({ type: "agent.thinking", thinking: b.thinking });
      }
      return out;
    }
    case "user": {
      const blocks: any[] = Array.isArray(line.message?.content) ? line.message.content : [];
      const out: PartialMaEvent[] = [];
      for (const b of blocks) {
        if (b.type === "tool_result")
          out.push({ type: "agent.tool_result", tool_use_id: b.tool_use_id, content: b.content, is_error: !!b.is_error });
      }
      return out;
    }
    case "result": {
      if (line.is_error)
        return [
          { type: "session.error", message: String(line.result ?? "error") },
          { type: "session.status_terminated" },
        ];
      return [{ type: "session.status_idle", stop_reason: { type: "end_turn", event_ids: [] } }];
    }
    default:
      return [];
  }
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
  return null;
}
