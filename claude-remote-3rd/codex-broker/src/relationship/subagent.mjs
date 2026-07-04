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
import { EVENT } from "../codex/events.mjs";
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { registerGate, gateIdForReply, answerGateFromReply, gateAskBody } from "./_gate.mjs";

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
    this._namedThread = false; // one-shot: name the thread once, after first bind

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

      // name the thread after the parent is known (one-shot, best-effort) so
      // `codex resume` / other clients see who owns it. The stored broker alias
      // is "codex" (its own bus id), so naming belongs here, not in the broker.
      if (!this._namedThread && this.parentAlias) {
        this._namedThread = true;
        void this.session.setName(this.parentAlias);
      }

      // a reply to an open gate? (normalized ref match)
      const gateId = gateIdForReply(this.gateByReplyRef, msg.replyTo);
      if (gateId != null) {
        answerGateFromReply({
          gates: this.openGates,
          byRef: this.gateByReplyRef,
          session: this.session,
          gateId,
          replyTo: msg.replyTo,
          body: msg.body
        });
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
        const result = await this.session.inject(msg.body);
        if (result === INJECT_DEFERRED) {
          // active turn is a non-steerable compact/review turn — do NOT ack, so
          // the bus redelivers this message once the thread is idle again.
          continue;
        }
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
    // reply against the ref it sees (shortRef of the gate message id).
    const receipt = await this._toParent(gateAskBody(event.actionType, event.prompt), {
      wake: true,
      expects_reply: true
    });
    const registered = registerGate({
      gates: this.openGates,
      byRef: this.gateByReplyRef,
      gateId: event.gateId,
      actionType: event.actionType,
      raw: event.raw,
      ref: receipt?.ref
    });
    if (!registered) {
      // could not obtain a correlatable ref — fail safe rather than dangle.
      this.session.resolveGate(event.gateId, null);
    }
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
