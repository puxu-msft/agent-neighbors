// codex-driver/index.ts — execution backend #3 (codex). The cloud-driver analog:
// an in-proc driver wrapping codex-broker's CodexConnection/CodexSession pool,
// instead of a claude child. Lives in MA, imports codex-broker's src/codex core;
// does NOT touch codex-broker's bus/relationship axes (MA is the parent here).
//
// KEY: codex-broker's CodexSession already has the gate machine built in
// (onServerRequest holds a promise, resolveGate answers it, timeout + close
// reject-all). So this driver is a thin translator, not a gate-machine rebuild.
import { EVENT, ACTION } from "../../codex-broker/src/codex/events.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../../codex-broker/src/codex/protocol.mjs";
import { codexNeutralToMa, maInboundToCodex } from "./translate";
import type { MaEvent, PartialMaEvent, InboundEvent } from "../core/types";
import { sessionNotice } from "../core/events";

// Keep the Codex gate open long enough that a human answering an MA
// tool_confirmation wins the race against Codex's built-in self-decline. MA's
// idle-reclaim (default 30min) is the real backstop for an abandoned gate.
const CODEX_GATE_TIMEOUT_MS = 30 * 60_000;

type GateEntry = { codexGateId: number | string; actionType: string };
type PerSession = { session: any; unsubscribe: () => void; gates: Map<string, GateEntry> };

/** A minimal view of codex-broker's CodexConnection (for injectable/testable typing). */
export type CodexConnectionLike = {
  openThread(opts?: Record<string, unknown>): Promise<any>;
  closeThread(threadId: string): void;
};

export function createCodexDriver(opts: {
  connection: CodexConnectionLike;
  onEvent?: (e: MaEvent) => void;
  idGen?: (p: "sevt") => string;
  now?: () => string | null;
}) {
  const sessions = new Map<string, PerSession>();

  // Mint + emit an MA event, RETURNING the minted id (mirrors cloud-driver's
  // Session.emit) so the gate handler can key gateMap on it without a wasteful
  // double-mint. The partial must NOT carry an `id` (emit owns it).
  const emit = (sid: string, partial: PartialMaEvent): string => {
    const id = opts.idGen ? opts.idGen("sevt") : "sevt_0";
    opts.onEvent?.({ ...partial, id, processed_at: opts.now ? opts.now() : null });
    return id;
  };

  /** Forward a codex neutral event to MA. REQUIRES_ACTION is special (gate). */
  const forward = (sid: string, e: { kind: string } & Record<string, any>) => {
    const ps = sessions.get(sid);
    if (!ps) return;
    if (e.kind === EVENT.REQUIRES_ACTION) {
      // Mint the MA event id, remember the codex gate under it, surface the
      // gate as an agent.tool_use + a requires_action idle citing that id.
      const maEventId = emit(sid, { type: "agent.tool_use", name: e.actionType, input: e.raw ?? {} });
      ps.gates.set(maEventId, { codexGateId: e.gateId, actionType: e.actionType });
      emit(sid, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [maEventId] } });
      return;
    }
    for (const partial of codexNeutralToMa(e)) emit(sid, partial);
  };

  return {
    async start({ sessionId }: { sessionId: string }): Promise<void> {
      const session = await opts.connection.openThread({ gateTimeoutMs: CODEX_GATE_TIMEOUT_MS });
      const unsubscribe = session.onEvent((e: any) => forward(sessionId, e));
      sessions.set(sessionId, { session, unsubscribe, gates: new Map() });
      emit(sessionId, { type: "session.status_running" });
    },

    async send(sessionId: string, event: InboundEvent): Promise<void> {
      const ps = sessions.get(sessionId);
      if (!ps) return;
      const action = maInboundToCodex(event);
      switch (action.kind) {
        case "inject":
          await ps.session.inject(action.text);
          return;
        case "interrupt":
          await ps.session.interrupt();
          return;
        case "confirm": {
          const gate = ps.gates.get(action.maEventId);
          if (!gate) return; // unknown/already-answered id — no-op
          ps.gates.delete(action.maEventId);
          const result = buildGateResult(gate.actionType, action.allow);
          const ok = ps.session.resolveGate(gate.codexGateId, result);
          // C1: the codex gate may have self-resolved (timeout) — resolveGate
          // returns false. Don't silently drop; tell the client the turn moved on.
          if (ok === false) {
            // The session LIVES (status_running follows) → an INFORMATIONAL session.notice, NOT a
            // session.error: every retry_status value would falsely signal impairment for a living session.
            emit(sessionId, sessionNotice("codex-gate-expired", { message: "gate expired before confirmation; codex applied a safe default" }));
            emit(sessionId, { type: "session.status_running" });
          }
          return;
        }
        default:
          return; // user.custom_tool_result etc. — no v1 codex action
      }
    },

    stop(sessionId: string): void {
      const ps = sessions.get(sessionId);
      if (!ps) return;
      ps.unsubscribe();
      // closeThread is a LOCAL detach (no thread/close RPC exists); the remote
      // thread lingers on the shared app-server until the process dies (ADR-028
      // evicted-thread limitation).
      try { opts.connection.closeThread(ps.session.threadId); } catch { /* best-effort */ }
      sessions.delete(sessionId);
    },

    /** Live codex session ids (for the server's connection-death sweep). */
    liveSessionIds(): string[] {
      return [...sessions.keys()];
    },
  };
}

/** Build the codex resolveGate result for a neutral action type + allow/deny. */
function buildGateResult(actionType: string, allow: boolean): unknown {
  switch (actionType) {
    case ACTION.APPROVAL:
      return approvalResult(allow ? "accept" : "decline");
    case ACTION.PERMISSIONS:
      // grant nothing on deny; on allow, echo the requested profile (least
      // privilege). The raw permission profile isn't carried here in v1, so
      // allow grants an empty profile — a documented v1 limitation.
      return permissionsResult(allow ? {} : {}, "turn");
    case ACTION.USER_INPUT:
      // MA has no free-text answer primitive (allow/deny only) — v1 lossy.
      return userInputResult({});
    case ACTION.ELICITATION:
      return elicitationResult(allow ? "accept" : "decline");
    default:
      return null; // safe default
  }
}
