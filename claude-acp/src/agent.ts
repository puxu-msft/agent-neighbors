import { randomUUID } from "node:crypto";
import { PROTOCOL_VERSION, type Agent } from "@agentclientprotocol/sdk";
import type {
  AuthenticateRequest,
  CancelNotification,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
} from "@agentclientprotocol/sdk";
import { AGENT_NAME, AGENT_VERSION } from "./meta.ts";

// Stage 0 placeholder agent: a minimal, correct ACP `Agent` with NO product
// logic. It exists only to (a) prove the stdio transport + handshake wiring and
// (b) give later stages a typed seam to grow the forked reducer-backed mapping
// core into. Every method returns the smallest valid response.
//
// Deliberately NOT advertising `_meta.claudeCode` capabilities yet — that block
// (with enhancement flags) lands in Stage 1 alongside the forked mapping core,
// keeping stage boundaries clean.

export function createNoopAgent(): Agent {
  return {
    initialize(_params: InitializeRequest): InitializeResponse {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: AGENT_NAME, version: AGENT_VERSION },
        agentCapabilities: {},
      };
    },

    newSession(_params: NewSessionRequest): NewSessionResponse {
      return { sessionId: randomUUID() };
    },

    authenticate(_params: AuthenticateRequest): void {
      // No auth scheme in v1 (the local Claude CLI handles its own login).
    },

    prompt(_params: PromptRequest): PromptResponse {
      // No model is driven yet; immediately end the turn.
      return { stopReason: "end_turn" };
    },

    cancel(_params: CancelNotification): void {
      // Nothing in-flight to cancel in the no-op agent.
    },
  };
}
