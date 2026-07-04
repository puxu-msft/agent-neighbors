/**
 * peer relationship — multiple parents, each driving its OWN Codex thread.
 *
 * Unlike subagent (single parent, rejects others), peer mode opens a fresh
 * thread per distinct parent (bounded by maxThreads) and routes each parent's
 * messages to its own thread. This is what makes Codex usable by several
 * concurrent Claude peers at once, each with an isolated conversation.
 *
 * Isolation: every parent gets its own CodexSession + its own per-peer gate
 * maps (openGates/gateByReplyRef). The shared _gate.mjs helpers are LOGIC over
 * those per-peer maps — no module-scope state — so two parents' gates never
 * cross-wire.
 *
 * Holds a CodexConnection (opens/owns the per-parent threads) + the bus. Knows
 * nothing about app-server internals (neutral events) nor intercom (bus port).
 */
import { EVENT } from "../codex/events.mjs";
import { INJECT_DEFERRED } from "../codex/session.mjs";
import { registerGate, gateIdForReply, answerGateFromReply, gateAskBody } from "./_gate.mjs";

const DEFAULT_MAX_THREADS = 8;

export class PeerRelationship {
  /**
   * @param {object} deps
   *   connection  a CodexConnection (opens per-parent threads)
   *   bus         a MessageBusPort adapter (already registered)
   *   logger
   *   maxThreads  cap on concurrent per-parent threads (default 8)
   *   store       optional thread-registry store (persist per-parent rows)
   *   resumed     optional [{peerId, session}] pre-resumed at boot to adopt
   */
  constructor({ connection, bus, logger, maxThreads, store, resumed } = {}) {
    this.connection = connection;
    this.bus = bus;
    this.logger = logger ?? null;
    this.maxThreads = maxThreads ?? DEFAULT_MAX_THREADS;
    this.store = store ?? null;

    /** peerId -> { peerId, alias, session, openGates, gateByReplyRef, unsubscribe } */
    this.peers = new Map();

    // adopt any boot-resumed sessions as existing peers. Re-name them on the
    // app-server (best-effort) — a name may not survive thread/resume, and a
    // resumed peer would otherwise be anonymous (the openThread path names new
    // parents; this covers the resume path). Mirrors the subagent reconnect.
    for (const r of resumed ?? []) {
      if (r?.peerId && r.session) {
        const alias = r.alias ?? r.peerId;
        this._adopt(r.peerId, alias, r.session);
        void r.session.setName(alias);
      }
    }
  }

  get peerCount() {
    return this.peers.size;
  }

  /**
   * Handle a batch of inbound bus messages. Returns accepted ids for ack.
   * Demux is by sender: a known parent routes to its thread; a new parent opens
   * a thread (bounded by maxThreads); over-cap is rejected with a receipt.
   */
  async handleInbound(messages) {
    const accepted = [];
    for (const msg of messages) {
      const peerId = msg.fromId ?? msg.from;
      let peer = this.peers.get(peerId);

      // a reply to one of THIS parent's open gates?
      if (peer) {
        const gateId = gateIdForReply(peer.gateByReplyRef, msg.replyTo);
        if (gateId != null) {
          answerGateFromReply({
            gates: peer.openGates,
            byRef: peer.gateByReplyRef,
            session: peer.session,
            gateId,
            replyTo: msg.replyTo,
            body: msg.body
          });
          accepted.push(msg.id);
          continue;
        }
      }

      // new parent -> open a thread (bounded)
      if (!peer) {
        if (this.peers.size >= this.maxThreads) {
          await this._rejectOverCap(msg);
          accepted.push(msg.id); // claim the rejection so we don't loop on it
          continue;
        }
        try {
          const session = await this.connection.openThread();
          peer = this._adopt(peerId, msg.from, session);
          this._persist(peer);
          // name the thread with the parent's alias (best-effort) so
          // `codex resume` / other clients see who owns it.
          void session.setName(msg.from);
          this.logger?.info?.("opened thread for peer", { peerId, alias: msg.from, threadId: session.threadId });
        } catch (error) {
          this.logger?.error?.("openThread failed", { peerId, error: String(error) });
          continue; // do not ack — redeliver
        }
      }

      // ordinary instruction -> inject into that parent's thread
      try {
        const result = await peer.session.inject(msg.body);
        if (result === INJECT_DEFERRED) {
          // non-steerable compact/review turn active — do NOT ack; the bus
          // redelivers once this parent's thread is idle again.
          continue;
        }
        accepted.push(msg.id);
      } catch (error) {
        this.logger?.error?.("inject failed", { peerId, error: String(error) });
        // do not ack — let it redeliver (at-least-once)
      }
    }
    return accepted;
  }

  // ---- per-peer wiring -------------------------------------------------------

  _adopt(peerId, alias, session) {
    const peer = {
      peerId,
      alias,
      session,
      openGates: new Map(),
      gateByReplyRef: new Map(),
      unsubscribe: null
    };
    peer.unsubscribe = session.onEvent((e) => this._onSessionEvent(peer, e));
    this.peers.set(peerId, peer);
    return peer;
  }

  _onSessionEvent(peer, event) {
    switch (event.kind) {
      case EVENT.MESSAGE:
        if (event.text) this._toPeer(peer, event.text);
        break;
      case EVENT.TURN_COMPLETED:
        this._toPeer(peer, `[codex turn ${event.status}]`, { wake: false });
        break;
      case EVENT.REQUIRES_ACTION:
        this._askPeer(peer, event);
        break;
      case EVENT.ERROR:
        this._toPeer(peer, `[codex error] ${event.message}`);
        break;
      default:
        break;
    }
  }

  async _toPeer(peer, body, { wake, expects_reply = false, reply_to = null } = {}) {
    try {
      return await this.bus.send({ to: peer.alias, body, wake, expects_reply, reply_to });
    } catch (error) {
      this.logger?.warn?.("send to peer failed", { peerId: peer.peerId, error: String(error) });
      return null;
    }
  }

  async _askPeer(peer, event) {
    const receipt = await this._toPeer(peer, gateAskBody(event.actionType, event.prompt), {
      wake: true,
      expects_reply: true
    });
    const registered = registerGate({
      gates: peer.openGates,
      byRef: peer.gateByReplyRef,
      gateId: event.gateId,
      actionType: event.actionType,
      raw: event.raw,
      ref: receipt?.ref
    });
    if (!registered) peer.session.resolveGate(event.gateId, null);
  }

  async _rejectOverCap(msg) {
    try {
      await this.bus.send({
        to: msg.from,
        body: `codex is at capacity (${this.maxThreads} concurrent sessions); please retry shortly.`,
        wake: false,
        reply_to: msg.id
      });
    } catch {
      // best-effort
    }
  }

  _persist(peer) {
    if (!this.store) return;
    this.store.putThread({
      peerId: peer.peerId,
      threadId: peer.session.threadId,
      sessionId: peer.session.sessionId ?? null,
      path: peer.session.rolloutPath ?? null,
      alias: peer.alias,
      status: "active"
    });
  }

  /**
   * Evict a peer: unsubscribe, close its thread on the connection, drop its
   * registry row, and free its maxThreads slot. Used by the broker's liveness
   * sweep when a parent goes offline (H1 — else rows/threads/slots leak forever).
   */
  closePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    peer.unsubscribe?.();
    this.connection?.closeThread?.(peer.session.threadId);
    this.store?.deleteThread?.(peerId);
    this.peers.delete(peerId);
    this.logger?.info?.("evicted offline peer", { peerId, threadId: peer.session.threadId });
    return true;
  }

  /** The peerIds currently holding a thread (for the broker's liveness sweep). */
  peerIds() {
    return [...this.peers.keys()];
  }

  close() {
    for (const peer of this.peers.values()) peer.unsubscribe?.();
    this.peers.clear();
  }
}
