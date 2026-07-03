/**
 * intercom-Redis bus adapter.
 *
 * Implements the MessageBusPort against intercom's storage lib so a Codex peer
 * appears as a first-class participant to the Claude sessions in the same repo.
 *
 * Key facts (verified against plugins/intercom/lib):
 *   - intercom owns its OWN redis client + namespace prefix
 *     `intercom:{<repoKey>}:`. We therefore import its lib and MUST run in the
 *     same namespace — set INTERCOM_PROJECT_DIR / cwd to the repo, or
 *     CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE. We do NOT use shared/redis/conn.
 *   - the Codex peer gets a synthetic, stable sid `codex-<ulid>` (charset
 *     [A-Za-z0-9_-]+). It has no ~/.claude/sessions PID file, so it is never
 *     force-DEAD and is purely beat-driven — we must beat < livenessTtl (45s).
 *   - inbox delivery is claim-then-emit / at-most-once at the store. We do NOT
 *     use collectPending().commit() (batch-granular). Instead we list the `new`
 *     box, hand each message to the destination, then claim() that one id after
 *     a successful handoff — giving at-least-once (dup-possible) semantics that
 *     never drop a peer message.
 */
import { sendMessage } from "../../../../plugins/intercom/lib/send-core.mjs";
import { ensureSessionRegistered, writeSelf } from "../../../../plugins/intercom/lib/identity.mjs";
import { claimAlias } from "../../../../plugins/intercom/lib/alias-claim.mjs";
import { beat } from "../../../../plugins/intercom/lib/heartbeat.mjs";
import { onlineAliases } from "../../../../plugins/intercom/lib/sessions.mjs";
import { getMessageStore, assertBackendReady } from "../../../../plugins/intercom/lib/storage/index.mjs";
import { ulid } from "../../../../plugins/intercom/lib/ulid.mjs";

const INBOX_NEW = (sid) => ({ kind: "inbox", sid, box: "new" });

export class IntercomBus {
  /**
   * @param {object} [opts]
   *   alias   desired Codex peer alias (e.g. "codex"); auto-assigned if absent
   *   sid     override the synthetic sid (else codex-<ulid>)
   *   logger  optional
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.logger = opts.logger ?? null;
    this.sid = opts.sid ?? `codex-${ulid()}`;
    this.alias = opts.alias ?? null;
    this.registered = false;
  }

  async register() {
    await assertBackendReady();
    if (this.alias) {
      // force a chosen name: claim it, then seed the self record + liveness.
      const { version } = await claimAlias(this.alias, this.sid);
      await writeSelf(this.sid, this.alias, version);
    } else {
      // auto-assign an adjective-animal alias + join the project room.
      const rec = await ensureSessionRegistered(this.sid);
      this.alias = rec?.alias ?? this.sid;
    }
    this.registered = true;
    this.logger?.info?.("codex peer registered", { sid: this.sid, alias: this.alias });
    return { peerId: this.sid, alias: this.alias };
  }

  async beat() {
    await beat(this.sid);
  }

  /**
   * Send from the Codex peer to another peer (alias or sid). Returns intercom's
   * text receipt. wake defaults are intercom's (directed p2p -> wake:true).
   */
  async send({ to, body, wake, expects_reply = false, reply_to = null }) {
    return sendMessage({
      from: this.alias,
      fromSid: this.sid,
      to,
      body,
      reply_to,
      expects_reply,
      wake
    });
  }

  /**
   * Pull unread directed messages for the Codex peer from the `new` inbox box.
   * Returns { messages, ack } where ack(ids) claims exactly those ids (call it
   * AFTER the messages were handed to Codex — claim-after-handoff).
   */
  async poll() {
    const ms = getMessageStore();
    const raw = await ms.list(INBOX_NEW(this.sid));
    const messages = raw
      .filter((m) => m && typeof m.id === "string" && m.from_sid !== this.sid) // self-skip by sid
      .map((m) => ({
        id: m.id,
        from: m.from,
        fromId: m.from_sid ?? null,
        body: m.body ?? "",
        wake: !!m.wake,
        replyTo: m.reply_to ?? null,
        expectsReply: !!m.expects_reply,
        _wake: !!m.wake // retained for claim's expectWake arg
      }));
    const byId = new Map(messages.map((m) => [m.id, m]));
    const ack = async (ids) => {
      for (const id of ids) {
        const m = byId.get(id);
        await ms.claim(this.sid, id, m ? m._wake : null);
      }
    };
    // strip the internal _wake before handing upward
    return { messages: messages.map(({ _wake, ...rest }) => rest), ack };
  }

  async listPeers() {
    const aliases = await onlineAliases();
    return aliases.filter((a) => a !== this.alias).map((alias) => ({ alias }));
  }

  close() {}
}
