/**
 * MessageBusPort — the pluggable message-bus contract.
 *
 * The broker core talks to peers only through this port. intercom-Redis is the
 * first adapter (bus/intercom.mjs); a managed-agents or direct-parent adapter
 * can be added later without touching the core. The port is deliberately the
 * honest superset of what intercom supports: register + periodic beat
 * (liveness), a directed send, and a PULL receive (poll + per-message ack),
 * because intercom has no server-push primitive.
 *
 * A conforming adapter implements:
 *
 *   register({ alias? })            -> { peerId, alias }   seed identity + liveness
 *   beat()                          -> void                call < TTL (default 45s)
 *   send({ to, body, wake?, expects_reply?, reply_to? }) -> receipt
 *   poll()                          -> { messages, ack(ids) }  claim after handoff
 *   listPeers()                     -> Peer[]
 *   close()                         -> void
 *
 * `messages` are neutral records: { id, from, fromId, body, wake, replyTo, expectsReply }.
 * Delivery is at-least-once: caller hands a message to its destination, THEN
 * calls ack([id]) to claim it. A crash between handoff and ack redelivers (a
 * possible duplicate), never silently drops.
 */

/** @typedef {{ id:string, from:string, fromId:string, body:string, wake:boolean, replyTo:(string|null), expectsReply:boolean }} BusMessage */

/**
 * In-memory bus adapter — for tests and the internal-loopback relationship.
 * Two peers can share one InMemoryBus to exchange messages without Redis.
 */
export class InMemoryBus {
  constructor() {
    this.inboxes = new Map(); // peerId -> BusMessage[]
    this.peers = new Map(); // peerId -> { peerId, alias, lastBeat }
    this.seq = 0;
  }

  /** Register a peer identity. Returns the stable id + alias. */
  register(peerId, { alias } = {}) {
    const resolved = { peerId, alias: alias ?? peerId, lastBeat: Date.now() };
    this.peers.set(peerId, resolved);
    if (!this.inboxes.has(peerId)) this.inboxes.set(peerId, []);
    return { peerId, alias: resolved.alias };
  }

  beat(peerId) {
    const p = this.peers.get(peerId);
    if (p) p.lastBeat = Date.now();
  }

  /** Send from `fromId` to peer alias/id `to`. */
  send({ fromId, from, to, body, wake = true, expects_reply = false, reply_to = null }) {
    const dest = this.#resolve(to);
    if (!dest) throw new Error(`InMemoryBus: unknown recipient ${to}`);
    const msg = {
      id: `m${++this.seq}`,
      from: from ?? fromId,
      fromId,
      body,
      wake,
      replyTo: reply_to,
      expectsReply: expects_reply
    };
    this.inboxes.get(dest).push(msg);
    return { ref: msg.id, id: msg.id, to: dest };
  }

  /** Pull unread for `peerId`. ack(ids) removes claimed messages. */
  poll(peerId) {
    const box = this.inboxes.get(peerId) ?? [];
    const messages = box.slice();
    const ack = (ids) => {
      const claim = new Set(ids);
      this.inboxes.set(
        peerId,
        (this.inboxes.get(peerId) ?? []).filter((m) => !claim.has(m.id))
      );
    };
    return { messages, ack };
  }

  listPeers() {
    return [...this.peers.values()].map((p) => ({ peerId: p.peerId, alias: p.alias }));
  }

  /** test hook: mark a peer dead so the broker's eviction sweep removes it. */
  setDead(peerId) {
    this._dead ??= new Set();
    this._dead.add(peerId);
  }

  async isPeerAlive(peerId) {
    return !(this._dead && this._dead.has(peerId));
  }

  close() {}

  #resolve(aliasOrId) {
    if (this.peers.has(aliasOrId)) return aliasOrId;
    for (const [id, p] of this.peers) {
      if (p.alias === aliasOrId) return id;
    }
    return null;
  }
}
