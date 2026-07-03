/**
 * broker — daemon that composes the three axes and runs the drive loops.
 *
 *   transport (CodexConnection ⨝ CodexSession) ⨝ bus (MessageBusPort) ⨝ relationship
 *
 * Responsibilities:
 *   - register the Codex peer on the bus + beat for liveness (< TTL)
 *   - poll the bus for inbound messages, hand to the relationship, ack accepted
 *   - write a pidfile for the spawned codex app-server so a crashed prior broker
 *     can be reaped on next start (SIGKILL/OOM leaves no graceful cleanup)
 *   - graceful shutdown via installLifecycle (release beat, close connection)
 *
 * Pooling: the broker holds a CodexConnection (one shared client, many threads
 * routed by threadId) instead of a bare session. This stage opens a SINGLE
 * thread + relationship (pool size 1), behaviourally equivalent to the prior
 * single-session broker; later stages add persistence, boot-resume, and a peer
 * mode that opens a thread per parent.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";

import { connectCodex } from "./codex/transport.mjs";
import { CodexConnection } from "./codex/connection.mjs";
import { createStore } from "./state/store.mjs";
import { reconcileOnBoot } from "./state/reconcile.mjs";
import { SubagentRelationship } from "./relationship/subagent.mjs";
import { PeerRelationship } from "./relationship/peer.mjs";

const BEAT_INTERVAL_MS = 15_000; // intercom TTL is 45s -> 3 beats per TTL
const POLL_INTERVAL_MS = 1_000;

export class CodexBroker {
  /**
   * @param {object} deps
   *   bus         a MessageBusPort adapter (not yet registered)
   *   cwd         working directory for the codex app-server
   *   logger      required
   *   pidfile     path to record the codex child pid
   *   relationship factory (session, bus, logger) -> relationship; default subagent
   *   beatIntervalMs / pollIntervalMs  overrides
   */
  constructor(deps) {
    this.bus = deps.bus;
    this.cwd = deps.cwd ?? process.cwd();
    this.logger = deps.logger;
    this.pidfile = deps.pidfile ?? path.join(this.cwd, ".codex-broker.pid");
    this.mode = deps.mode ?? "subagent"; // "subagent" (single parent) | "peer" (many)
    this.makeRelationship = deps.relationship ?? ((d) => new SubagentRelationship(d));
    this.maxThreads = deps.maxThreads ?? 8;
    this.beatIntervalMs = deps.beatIntervalMs ?? BEAT_INTERVAL_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 30_000; // peer-mode offline eviction
    this.dataDir = deps.dataDir ?? process.env.CODEX_BROKER_DATA_DIR ?? path.join(os.homedir(), ".codex-broker");
    // injectable transport connect for $0 tests (default: real codex spawn).
    this._connect = deps.connect ?? ((cwd) => connectCodex(cwd, {}));

    this.connection = null;
    this.store = null;
    this.relationship = null;
    this.beatTimer = null;
    this.pollTimer = null;
    this.stopped = false;
  }

  async start() {
    this.reapStaleCodex();
    this.store = createStore(this.dataDir);

    // spawn + connect the codex app-server, wrap in the pool connection
    const client = await this._connect(this.cwd);
    this.connection = new CodexConnection(client, { logger: this.logger });
    this.writePidfile(this.connection.pid);

    // Reuse a STABLE bus sid across restarts (else IntercomBus mints a fresh
    // codex-<ulid> each boot, the peerId changes, and getThread never matches —
    // silently breaking subagent-mode resume). Persist one in the store and
    // apply it to the bus before registering.
    if (this.bus?.setSid && typeof this.bus.setSid === "function") {
      let sid = this.store.getMeta("broker_sid");
      if (!sid) {
        sid = this.bus.sid ?? `codex-${Date.now()}`;
        this.store.setMeta("broker_sid", sid);
      }
      this.bus.setSid(sid);
    }

    // register the Codex peer on the bus (rows are keyed by peerId)
    const reg = await this.bus.register();
    this.peerId = reg.peerId;
    this.logger.info("bus peer registered", reg);

    if (this.mode === "peer") {
      await this._startPeer();
    } else {
      await this._startSubagent(reg);
    }

    // drive loops
    this.beatTimer = setInterval(() => this.bus.beat().catch((e) => this.logger.warn("beat failed", { error: String(e) })), this.beatIntervalMs);
    this.beatTimer.unref?.();
    this.pollTimer = setInterval(() => this.pollOnce(), this.pollIntervalMs);
    this.pollTimer.unref?.();

    // peer mode: periodically evict offline parents so rows/threads/maxThreads
    // slots don't leak forever (H1). Only if the bus reports liveness.
    if (this.mode === "peer" && typeof this.bus.isPeerAlive === "function") {
      this.sweepTimer = setInterval(() => this.sweepOnce(), this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }

    return this;
  }

  async sweepOnce() {
    if (this.stopped || !this.relationship?.peerIds) return;
    try {
      for (const peerId of this.relationship.peerIds()) {
        const alive = await this.bus.isPeerAlive(peerId);
        if (!alive) this.relationship.closePeer(peerId);
      }
    } catch (error) {
      this.logger.warn("peer sweep failed", { error: String(error) });
    }
  }

  /** subagent mode: one thread bound to the first parent, resume it if persisted. */
  async _startSubagent(reg) {
    let session = null;
    const existing = this.store.getThread(reg.peerId);
    if (existing) {
      // Resume ONLY our own row — never the resume-all reconcile, which would
      // also re-attach foreign (e.g. peer-mode) rows on a shared data dir and
      // orphan those sessions. On failure, drop the row honestly + open fresh.
      try {
        session = await this.connection.resumeThread(existing.threadId);
        this.logger.info("resumed prior thread", { peerId: reg.peerId, threadId: existing.threadId });
      } catch (error) {
        this.store.deleteThread(reg.peerId);
        this.logger.warn("prior thread not resumable; opening fresh", { peerId: reg.peerId, error: String(error) });
      }
    }
    if (!session) {
      session = await this.connection.openThread();
      this.store.putThread({
        peerId: reg.peerId,
        threadId: session.threadId,
        sessionId: session.sessionId ?? null,
        path: session.rolloutPath ?? null,
        alias: reg.alias ?? null,
        status: "active"
      });
    }
    this.logger.info("codex thread ready", { threadId: session.threadId, resumed: !!existing && !!session });
    this.relationship = this.makeRelationship({ session, bus: this.bus, logger: this.logger });
  }

  /** peer mode: many threads, one per parent, opened on demand + boot-resumed. */
  async _startPeer() {
    // resume every persisted per-parent thread, then hand the survivors to the
    // peer relationship to adopt; new parents open fresh threads on demand.
    const { resumed, dropped } = await reconcileOnBoot({
      store: this.store,
      connection: this.connection,
      bus: this.bus,
      logger: this.logger
    });
    if (dropped.length) this.logger.warn("dropped unresumable threads", { dropped });
    // enrich resumed entries with the persisted alias for the relationship
    const adopt = resumed.map((r) => ({ peerId: r.peerId, session: r.session, alias: this.store.getThread(r.peerId)?.alias }));
    this.relationship = new PeerRelationship({
      connection: this.connection,
      bus: this.bus,
      logger: this.logger,
      maxThreads: this.maxThreads,
      store: this.store,
      resumed: adopt
    });
    this.logger.info("peer mode ready", { resumed: resumed.length, maxThreads: this.maxThreads });
  }

  async pollOnce() {
    if (this.stopped) return;
    try {
      const { messages, ack } = await this.bus.poll();
      if (!messages.length) return;
      const accepted = await this.relationship.handleInbound(messages);
      if (accepted.length) await ack(accepted);
    } catch (error) {
      this.logger.warn("poll cycle failed", { error: String(error) });
    }
  }

  reapStaleCodex() {
    try {
      if (!fs.existsSync(this.pidfile)) return;
      const pid = parseInt(fs.readFileSync(this.pidfile, "utf8").trim(), 10);
      if (pid > 0) {
        try {
          process.kill(pid, "SIGTERM");
          this.logger.warn("reaped stale codex app-server from prior run", { pid });
        } catch {
          // already gone — fine
        }
      }
      fs.rmSync(this.pidfile, { force: true });
    } catch (error) {
      this.logger.warn("stale-codex reap failed", { error: String(error) });
    }
  }

  writePidfile(pid) {
    if (!pid) return;
    try {
      fs.writeFileSync(this.pidfile, `${pid}\n`, "utf8");
    } catch (error) {
      this.logger.warn("pidfile write failed", { error: String(error) });
    }
  }

  async shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    try {
      this.relationship?.close?.();
      await this.connection?.close?.();
      this.bus?.close?.();
      // keep the thread rows (boot-resume picks them up); just close the handle.
      this.store?.close?.();
    } finally {
      try {
        fs.rmSync(this.pidfile, { force: true });
      } catch {
        // best-effort
      }
    }
  }
}
