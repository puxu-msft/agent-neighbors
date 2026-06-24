import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInitialState } from "../src/reducer/state.ts";
import { reduce } from "../src/reducer/reduce.ts";
import type { SdkMessage, TurnSettle } from "../src/reducer/types.ts";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/", import.meta.url));

export interface StockFixture {
  updates: Array<{ sessionUpdate: string; params: Record<string, unknown> }>;
  agentRequests: Array<{ method: string; params: unknown; response: unknown }>;
  response: { stopReason: string; usage: unknown };
}

export function loadSdkMessages(name: string): SdkMessage[] {
  const text = readFileSync(`${FIXTURE_DIR}${name}.sdk.jsonl`, "utf8").trim();
  return text.split("\n").map((line) => JSON.parse(line) as SdkMessage);
}

export function loadStock(name: string): StockFixture {
  return JSON.parse(readFileSync(`${FIXTURE_DIR}${name}.acp.json`, "utf8")) as StockFixture;
}

export interface ReducerRun {
  frames: Record<string, unknown>[];
  events: { kind: string; data: Record<string, unknown> }[];
  settle: TurnSettle | undefined;
}

/** Feed a fixture's SDK messages through the reducer; collect frames + events + settle. */
export function runReducer(name: string): ReducerRun {
  const state = createInitialState();
  const frames: Record<string, unknown>[] = [];
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  let settle: TurnSettle | undefined;
  for (const msg of loadSdkMessages(name)) {
    const result = reduce(state, msg);
    for (const f of result.frames) {
      frames.push(f as unknown as Record<string, unknown>);
    }
    for (const e of result.events ?? []) {
      events.push(e);
    }
    if (result.settle) {
      settle = result.settle;
    }
  }
  return { frames, events, settle };
}

// ---- behavioral projection ----------------------------------------------------

function get(o: Record<string, unknown>, k: string): unknown {
  return o[k];
}

function content(o: Record<string, unknown>): unknown {
  const c = o.content as { text?: unknown } | undefined;
  return c?.text;
}

function metaToolResponse(o: Record<string, unknown>): unknown {
  const meta = o._meta as { claudeCode?: { toolResponse?: unknown } } | undefined;
  return meta?.claudeCode?.toolResponse;
}

/**
 * Project a frame to its behaviorally-significant fields (type + key fields) — a
 * behavioral oracle, NOT byte-equality, per the project's tests-behavior
 * discipline. Both reducer output and stock capture project the same way.
 */
export function project(u: Record<string, unknown>): Record<string, unknown> {
  const su = u.sessionUpdate as string;
  switch (su) {
    case "usage_update":
      return {
        su,
        used: get(u, "used"),
        size: get(u, "size"),
        cost: (u.cost as { amount?: unknown } | undefined)?.amount,
      };
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk":
      return { su, text: content(u), messageId: get(u, "messageId") ?? undefined };
    case "tool_call":
      return {
        su,
        toolCallId: get(u, "toolCallId"),
        title: get(u, "title"),
        kind: get(u, "kind"),
        status: get(u, "status"),
        rawInput: get(u, "rawInput"),
        content: get(u, "content"),
        locations: get(u, "locations"),
      };
    case "tool_call_update":
      return {
        su,
        toolCallId: get(u, "toolCallId"),
        status: get(u, "status"),
        title: get(u, "title"),
        kind: get(u, "kind"),
        rawInput: get(u, "rawInput"),
        content: get(u, "content"),
        locations: get(u, "locations"),
        rawOutput: get(u, "rawOutput"),
      };
    default:
      return { su };
  }
}

/**
 * Whether a STOCK fixture frame is one the fork is expected to reproduce. Excludes
 * the leading available_commands_update (a session-setup artifact whose
 * descriptions are not on the SDK wire — produced by the agent, not the reducer)
 * and the PostToolUse hook-diff tool_call_update (an async refinement the fork
 * intentionally skips — spec §6: it emits the tool_result update directly).
 */
export function isReducerReproduced(frame: {
  sessionUpdate: string;
  params: Record<string, unknown>;
}): boolean {
  if (frame.sessionUpdate === "available_commands_update") {
    return false;
  }
  if (
    frame.sessionUpdate === "tool_call_update" &&
    metaToolResponse(frame.params) !== undefined &&
    frame.params.status === undefined
  ) {
    return false;
  }
  return true;
}

/** The stock fixture's frames, filtered to what the fork reproduces, projected. */
export function expectedFrames(name: string): Record<string, unknown>[] {
  return loadStock(name)
    .updates.filter(isReducerReproduced)
    .map((u) => project(u.params));
}
