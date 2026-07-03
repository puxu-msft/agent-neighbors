/**
 * subagent relationship — Claude drives Codex like a subagent, both sides
 * exchanging SendMessages mid-flight.
 *
 * This is the first relationship mode. It wires a CodexSession (core) to a
 * MessageBusPort (bus) with subagent semantics:
 *
 *   - inbound bus message -> session.inject (idle: new turn; running: steer)
 *   - session assistant output -> bus send back to the bound parent
 *   - session requires-action gate -> bus send (expects_reply) to the parent;
 *     the parent's reply resolves the gate
 *
 * Single-parent binding: intercom p2p has no "who is my driver", so the first
 * inbound sender becomes THE parent. Messages from other senders are rejected
 * with a receipt. Multi-parent collaboration is a future peer/group mode.
 *
 * Knows nothing about app-server internals (only neutral events) and nothing
 * about intercom (only the bus port) — it is the composition seam.
 */
import { EVENT, ACTION } from "../codex/events.mjs";
import { approvalResult, permissionsResult, userInputResult, elicitationResult } from "../codex/protocol.mjs";

/**
 * Normalize a message ref to intercom's canonical form: strip a leading `#`
 * (the parent is shown `[#A1B2C3 …]` and may reply with the `#`) and reduce to
 * the last-6 shortRef (a client may thread against the full ulid). Mirrors
 * intercom's own `String(replyTo).replace(/^#/,'')` + `shortRef` matching.
 */
function normalizeRef(ref) {
  if (ref == null) return null;
  const bare = String(ref).replace(/^#/, "");
  return bare.length > 6 ? bare.slice(-6) : bare;
}

export class SubagentRelationship {
  /**
   * @param {object} deps  { session, bus, logger }
   *   session  a CodexSession
   *   bus      a MessageBusPort adapter (already registered)
   */
  constructor({ session, bus, logger } = {}) {
    this.session = session;
    this.bus = bus;
    this.logger = logger ?? null;

    this.parentAlias = null; // the single bound parent (alias/id we reply to)
    this.parentId = null;

    /** gateId -> { actionType } awaiting a parent reply (correlation). */
    this.openGates = new Map();
    /** reply_to ref of the last gate message, to correlate the parent's answer. */
    this.gateByReplyRef = new Map(); // messageId(ref) -> gateId

    this.unsubscribe = this.session.onEvent((e) => this._onSessionEvent(e));
  }

  get boundParent() {
    return this.parentAlias;
  }

  /**
   * Handle a batch of inbound bus messages. Returns the ids that were accepted
   * (handed to Codex) so the caller can ack exactly those (claim-after-handoff).
   */
  async handleInbound(messages) {
    const accepted = [];
    for (const msg of messages) {
      // bind the parent on first contact
      if (!this.parentAlias) {
        this.parentAlias = msg.from;
        this.parentId = msg.fromId;
        this.logger?.info?.("bound parent", { parent: this.parentAlias });
      }

      // a reply to an open gate? Normalize the ref the way intercom does: the
      // parent is shown a `#<shortRef>` and may reply with the bare shortRef,
      // a leading `#`, or (some clients) the full id — key on the last-6 sans #.
      const replyRef = normalizeRef(msg.replyTo);
      if (replyRef && this.gateByReplyRef.has(replyRef)) {
        this._answerGateFromParent(msg, replyRef);
        accepted.push(msg.id);
        continue;
      }

      // reject non-parent senders (single-parent constraint)
      if (msg.from !== this.parentAlias && msg.fromId !== this.parentId) {
        await this._rejectOtherSender(msg);
        accepted.push(msg.id); // claim it so we don't re-process the rejection
        continue;
      }

      // ordinary instruction -> inject into Codex (idle: turn/start; running: steer)
      try {
        await this.session.inject(msg.body);
        accepted.push(msg.id);
      } catch (error) {
        this.logger?.error?.("inject failed", { error: String(error) });
        // do not ack — let it redeliver (at-least-once)
      }
    }
    return accepted;
  }

  // ---- session -> parent ----------------------------------------------------

  _onSessionEvent(event) {
    switch (event.kind) {
      case EVENT.MESSAGE:
        if (event.text) this._toParent(event.text);
        break;
      case EVENT.TURN_COMPLETED:
        this._toParent(`[codex turn ${event.status}]`, { wake: false });
        break;
      case EVENT.REQUIRES_ACTION:
        this._askParent(event);
        break;
      case EVENT.ERROR:
        this._toParent(`[codex error] ${event.message}`);
        break;
      default:
        break; // deltas / items / raw are not forwarded by default
    }
  }

  async _toParent(body, { wake, expects_reply = false, reply_to = null } = {}) {
    if (!this.parentAlias) return null;
    try {
      return await this.bus.send({ to: this.parentAlias, body, wake, expects_reply, reply_to });
    } catch (error) {
      this.logger?.warn?.("send to parent failed", { error: String(error) });
      return null;
    }
  }

  /** Surface a requires-action gate to the parent as an expects_reply message. */
  async _askParent(event) {
    if (!this.parentAlias) {
      // no parent yet — apply the session's safe default immediately
      this.session.resolveGate(event.gateId, null);
      return;
    }
    // Correlate on the REAL message ref the bus returns: the parent threads its
    // reply against the ref it sees (shortRef of the gate message id), NOT a
    // synthetic string. Store the gate params too, for building the response.
    const receipt = await this._toParent(`[codex needs ${event.actionType}] ${event.prompt}\n(reply to this message to answer)`, {
      wake: true,
      expects_reply: true
    });
    const ref = normalizeRef(receipt?.ref);
    if (!ref) {
      // could not obtain a correlatable ref — fail safe rather than dangle.
      this.session.resolveGate(event.gateId, null);
      return;
    }
    this.openGates.set(event.gateId, { actionType: event.actionType, raw: event.raw });
    this.gateByReplyRef.set(ref, event.gateId);
  }

  /** Translate the parent's free-text reply into a gate response. */
  _answerGateFromParent(msg, replyRef) {
    const gateId = this.gateByReplyRef.get(replyRef);
    const gate = this.openGates.get(gateId);
    this.gateByReplyRef.delete(replyRef);
    this.openGates.delete(gateId);
    if (!gate) return;

    const text = (msg.body ?? "").trim().toLowerCase();
    const affirmative = /^(y|yes|approve|accept|allow|ok|go)\b/.test(text);

    let result;
    switch (gate.actionType) {
      case ACTION.APPROVAL:
        // command / file-change approvals answer with { decision }
        result = approvalResult(affirmative ? "accept" : "decline");
        break;
      case ACTION.PERMISSIONS:
        // permission escalation answers with a { permissions, scope } profile;
        // grant only when affirmative, and only the requested profile (no
        // broadening here — least privilege), else an empty (deny) profile.
        result = affirmative ? permissionsResult(gate.raw?.permissions ?? gate.raw?.profile ?? {}, "turn") : permissionsResult({}, "turn");
        break;
      case ACTION.USER_INPUT: {
        // key answers by the real question id(s) from the request params.
        const questions = gate.raw?.questions ?? [];
        const qid = questions[0]?.id ?? "answer";
        result = userInputResult({ [qid]: [msg.body ?? ""] });
        break;
      }
      case ACTION.ELICITATION:
        result = elicitationResult(affirmative ? "accept" : "decline");
        break;
      default:
        result = null; // safe default
    }
    this.session.resolveGate(gateId, result);
  }

  async _rejectOtherSender(msg) {
    try {
      await this.bus.send({
        to: msg.from,
        body: `codex is bound to ${this.parentAlias} for this session; not accepting instructions from others.`,
        wake: false,
        reply_to: msg.id
      });
    } catch {
      // best-effort
    }
  }

  close() {
    this.unsubscribe?.();
  }
}
