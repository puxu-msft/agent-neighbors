/**
 * _gate.mjs — shared gate-correlation helpers for relationship modes.
 *
 * These are LOGIC, not STATE. Every function operates on maps + a session
 * passed in by the caller, so each relationship instance (subagent, peer, and
 * per-peer within peer mode) keeps its OWN `openGates`/`gateByReplyRef`. Never
 * hoist those maps to module scope — two concurrent parents' gates would
 * cross-wire.
 */
import { ACTION } from "../codex/events.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../codex/protocol.mjs";

/**
 * Normalize a message ref to intercom's canonical form: strip a leading `#`
 * (the parent is shown `[#A1B2C3 …]` and may reply with the `#`) and reduce to
 * the last-6 shortRef (a client may thread against the full ulid). Mirrors
 * intercom's own `String(replyTo).replace(/^#/,'')` + `shortRef` matching.
 */
export function normalizeRef(ref) {
  if (ref == null) return null;
  const bare = String(ref).replace(/^#/, "");
  return bare.length > 6 ? bare.slice(-6) : bare;
}

/**
 * Register a held gate against the ref the recipient will thread its reply on.
 * `gates` and `byRef` are the caller instance's per-instance maps.
 */
export function registerGate({ gates, byRef, gateId, actionType, raw, ref }) {
  const nref = normalizeRef(ref);
  if (!nref) return false;
  gates.set(gateId, { actionType, raw });
  byRef.set(nref, gateId);
  return true;
}

/** Look up the gateId a reply ref correlates to (normalized), or null. */
export function gateIdForReply(byRef, replyTo) {
  const nref = normalizeRef(replyTo);
  return nref && byRef.has(nref) ? byRef.get(nref) : null;
}

/**
 * Resolve a held gate from a parent's free-text reply. Operates on the caller's
 * maps + session; builds the correct response envelope per neutral action type.
 */
export function answerGateFromReply({ gates, byRef, session, gateId, replyTo, body }) {
  const nref = normalizeRef(replyTo);
  const gate = gates.get(gateId);
  if (nref) byRef.delete(nref);
  gates.delete(gateId);
  if (!gate) return;

  const text = (body ?? "").trim().toLowerCase();
  const affirmative = /^(y|yes|approve|accept|allow|ok|go)\b/.test(text);

  let result;
  switch (gate.actionType) {
    case ACTION.APPROVAL:
      result = approvalResult(affirmative ? "accept" : "decline");
      break;
    case ACTION.PERMISSIONS:
      // grant only when affirmative, and only the requested profile (least
      // privilege — no broadening), else an empty (deny) profile.
      result = affirmative ? permissionsResult(gate.raw?.permissions ?? gate.raw?.profile ?? {}, "turn") : permissionsResult({}, "turn");
      break;
    case ACTION.USER_INPUT: {
      const questions = gate.raw?.questions ?? [];
      const qid = questions[0]?.id ?? "answer";
      result = userInputResult({ [qid]: [body ?? ""] });
      break;
    }
    case ACTION.ELICITATION:
      result = elicitationResult(affirmative ? "accept" : "decline");
      break;
    default:
      result = null; // safe default
  }
  session.resolveGate(gateId, result);
}

/** The standard body a gate ask sends to the parent (expects_reply). */
export function gateAskBody(actionType, prompt) {
  return `[codex needs ${actionType}] ${prompt}\n(reply to this message to answer)`;
}
