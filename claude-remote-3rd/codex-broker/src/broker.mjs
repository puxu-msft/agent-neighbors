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
    this.makeRelationship = deps.relationship ?? ((d) => new SubagentRelationship(d));
    this.beatIntervalMs = deps.beatIntervalMs ?? BEAT_INTERVAL_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.dataDir = deps.dataDir ?? process.env.CODEX_BROKER_DATA_DIR ?? path.join(os.homedir(), ".codex-broker");

    this.connection = null;
    this.store = null;
    /** the single relationship this stage drives (pool size 1) */
    this.relationship = null;
    this.beatTimer = null;
    this.pollTimer = null;
    this.stopped = false;
  }

  async start() {
    this.reapStaleCodex();
    this.store = createStore(this.dataDir);

    // 1. spawn + connect the codex app-server, wrap in the pool connection
    const client = await connectCodex(this.cwd, {});
    this.connection = new CodexConnection(client, { logger: this.logger });
    this.writePidfile(this.connection.pid);

    // 2. register the peer on the bus first (we key thread rows by peerId)
    const reg = await this.bus.register();
    this.peerId = reg.peerId;
    this.logger.info("bus peer registered", reg);

    // 2b. boot-resume: re-attach any persisted thread for this peer; else open
    // a fresh one. (This stage is single-parent, so at most one row.)
    let session;
    const existing = this.store.getThread(reg.peerId);
    if (existing) {
      const { resumed, dropped } = await reconcileOnBoot({
        store: this.store,
        connection: this.connection,
        bus: this.bus,
        logger: this.logger
      });
      session = resumed.find((r) => r.peerId === reg.peerId)?.session ?? null;
      if (!session) {
        this.logger.warn("prior thread not resumable; opening fresh", { peerId: reg.peerId, dropped });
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

    // 3. build the relationship over that session
    this.relationship = this.makeRelationship({ session, bus: this.bus, logger: this.logger });

    // 4. drive loops
    this.beatTimer = setInterval(() => this.bus.beat().catch((e) => this.logger.warn("beat failed", { error: String(e) })), this.beatIntervalMs);
    this.beatTimer.unref?.();
    this.pollTimer = setInterval(() => this.pollOnce(), this.pollIntervalMs);
    this.pollTimer.unref?.();

    return this;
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
