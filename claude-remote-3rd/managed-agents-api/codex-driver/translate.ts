// codex-driver/translate.ts — pure translation between codex-broker's neutral
// event model and MA's event/inbound vocabulary. No I/O, no state.
//
// Direction 1 (codexNeutralToMa): a codex-broker neutral EVENT → 0+ MA
// PartialMaEvents (the driver stamps ids). REQUIRES_ACTION is NOT translated
// here — it needs id-minting + gateMap bookkeeping, so the driver handles it.
//
// Direction 2 (maInboundToCodex): an MA InboundEvent → a codex-broker action
// descriptor the driver applies to a CodexSession.
import { EVENT } from "../../codex-broker/src/codex/events.mjs";
import type { PartialMaEvent, InboundEvent } from "../core/types";
import { sessionError } from "../core/events";

/** Flatten MA content (a bare string or a block array) to plain text. */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("");
  return "";
}

/**
 * Map one codex neutral event to 0+ MA events (pre-stamp). REQUIRES_ACTION
 * returns [] — the driver builds its gate events with a minted id instead.
 */
export function codexNeutralToMa(e: { kind: string } & Record<string, any>): PartialMaEvent[] {
  switch (e.kind) {
    case EVENT.MESSAGE:
      return e.text ? [{ type: "agent.message", content: [{ type: "text", text: e.text }] }] : [];
    case EVENT.TURN_STARTED:
      return [{ type: "session.status_running" }];
    case EVENT.TURN_COMPLETED:
      return [{ type: "session.status_idle", stop_reason: { type: "end_turn" } }];
    case EVENT.ERROR:
      // A codex hard error → a GENUINE, SDK-faithful session.error (unknown_error + terminal).
      return [sessionError(String(e.message ?? "codex error"))];
    case EVENT.ITEM: {
      // v1: surface a structured item as an agent.tool_use (no tool_result
      // correlation — the claude toolMap machinery is claude-specific). Drop
      // items with no meaningful type.
      const t = e.itemType;
      if (t === "commandExecution" || t === "fileChange" || t === "mcpToolCall") {
        return [{ type: "agent.tool_use", name: t, input: e.item ?? {} }];
      }
      return [];
    }
    // MESSAGE_DELTA, RAW, THREAD_READY, other ITEM types: no MA projection.
    default:
      return [];
  }
}

/** A neutral description of what an inbound MA event asks the codex session to do. */
export type CodexAction =
  | { kind: "inject"; text: string }
  | { kind: "interrupt" }
  | { kind: "confirm"; maEventId: string; allow: boolean }
  | { kind: "none" };

/** Map an inbound MA event to a codex action (the driver applies it). */
export function maInboundToCodex(event: InboundEvent): CodexAction {
  switch (event.type) {
    case "user.message":
      return { kind: "inject", text: textOfContent(event.content) };
    case "user.interrupt":
    case "interrupt":
      return { kind: "interrupt" };
    case "user.tool_confirmation": {
      const maEventId = (event as any).tool_use_id as string;
      const allow = (event as any).result === "allow";
      return { kind: "confirm", maEventId, allow };
    }
    // user.custom_tool_result and anything else: no codex-side action in v1.
    default:
      return { kind: "none" };
  }
}
