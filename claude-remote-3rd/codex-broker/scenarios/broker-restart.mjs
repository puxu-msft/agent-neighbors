/**
 * broker-restart — no-billing scenario for the broker orchestration layer,
 * the coverage gap that let the subagent-resume bug ship (C1/M2).
 *
 * Verifies (fake connect + fake bus + temp sqlite, $0):
 *   - subagent mode persists a STABLE sid across restarts (so the peerId — and
 *     thus the thread-registry key — is stable), and a second CodexBroker on
 *     the SAME data dir RESUMES the prior thread instead of opening a fresh one
 *   - peer mode evicts an offline parent (sweepOnce), freeing its row + slot
 *
 * Run: bun scenarios/broker-restart.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexBroker } from "../src/broker.mjs";
import { createStore } from "../src/state/store.mjs";
import { METHOD } from "../src/codex/protocol.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Fake app-server client: thread/start + thread/resume hand out ids. */
/** Fake app-server client: thread/start + thread/resume hand out ids. The
 * `startAt` offset makes a restart's fresh client mint DIFFERENT threadIds than
 * the first boot, so the "resumed session carries the prior threadId" assertion
 * is discriminating (a fresh thread/start would yield a new id, not thr_1). */
function makeFakeClient(startAt = 0) {
  let n = startAt;
  const client = {
    sent: [],
    notificationHandler: null,
    serverRequestHandler: null,
    pid: 1234,
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestHandler(fn) { this.serverRequestHandler = fn; },
    async request(method, params) {
      this.sent.push({ method, params });
      if (method === METHOD.THREAD_START) return { thread: { id: `thr_${++n}`, sessionId: `sess_${n}`, path: `/roll/${n}.jsonl` } };
      if (method === METHOD.THREAD_RESUME) return { thread: { id: params.threadId } };
      return {};
    },
    async close() {}
  };
  return client;
}

/** Fake bus mirroring IntercomBus's no-arg register + setSid + liveness. */
function makeFakeBus() {
  return {
    sid: `codex-random-${Math.random().toString(36).slice(2)}`, // mimics fresh ulid each boot
    alias: "codex",
    registered: false,
    dead: new Set(),
    setSid(sid) { if (!this.registered && sid) this.sid = sid; },
    async register() { this.registered = true; return { peerId: this.sid, alias: this.alias }; },
    async beat() {},
    async send() { return { ref: "r", id: "r" }; },
    async poll() { return { messages: [], ack: async () => {} }; },
    async isPeerAlive(peerId) { return !this.dead.has(peerId); },
    listPeers() { return []; },
    close() {}
  };
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "codex-broker-restart-"));
  try {
    // --- subagent mode: boot, persist, restart, RESUME ---
    const client1 = makeFakeClient();
    const bus1 = makeFakeBus();
    const broker1 = new CodexBroker({ bus: bus1, cwd: dir, logger: silent, dataDir: dir, connect: async () => client1, pollIntervalMs: 999999, beatIntervalMs: 999999, autoCompact: true, compactRatio: 0.7 });
    await broker1.start();
    const firstThread = broker1.relationship.session.threadId;
    const stableSid = bus1.sid;
    check("subagent boot opened a thread + persisted a stable sid", !!firstThread && !!broker1.store.getMeta("broker_sid"));
    // M1: the opt-in autoCompact/compactRatio deps reach the session (via the
    // connection's sessionDefaults) — else the threshold knob is inert.
    check("autoCompact/compactRatio deps reach the session (opt-in wired)", broker1.relationship.session.autoCompact === true && broker1.relationship.session.compactRatio === 0.7);
    await broker1.shutdown();

    // restart: fresh broker, fresh client, fresh bus (new random sid) on SAME dir.
    // client2 starts its id counter at 10 so a (buggy) fresh thread/start would
    // yield thr_11, NOT the persisted thr_1 — making the resume assertion below
    // discriminating.
    const client2 = makeFakeClient(10);
    const bus2 = makeFakeBus(); // its sid is a NEW random value — the broker must override it from the store
    const broker2 = new CodexBroker({ bus: bus2, cwd: dir, logger: silent, dataDir: dir, connect: async () => client2, pollIntervalMs: 999999, beatIntervalMs: 999999 });
    await broker2.start();
    check("restart reused the stable sid (not the bus's fresh random one)", bus2.sid === stableSid);
    const issuedResume = client2.sent.some((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === firstThread);
    check("restart RESUMED the prior thread (not a fresh thread/start)", issuedResume);
    check("resumed session carries the prior threadId", broker2.relationship.session.threadId === firstThread);
    await broker2.shutdown();

    // --- L2: subagent must NOT resume foreign (peer-keyed) rows on a shared dir ---
    // seed a foreign row, then boot a subagent broker: it must resume ONLY its own
    // row (thread/resume for the subagent thread), never the foreign one.
    const foreignStore = createStore(dir);
    foreignStore.putThread({ peerId: "foreign-parent", threadId: "thr_foreign", sessionId: "sf", path: null, alias: "ghost", status: "active" });
    foreignStore.close();
    const client4 = makeFakeClient(20);
    const bus4 = makeFakeBus();
    const broker4 = new CodexBroker({ bus: bus4, cwd: dir, logger: silent, dataDir: dir, connect: async () => client4, pollIntervalMs: 999999, beatIntervalMs: 999999 });
    await broker4.start();
    const resumedForeign = client4.sent.some((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === "thr_foreign");
    check("subagent did NOT resume the foreign peer-keyed row", !resumedForeign);
    check("foreign row left intact (not adopted/orphaned)", !!broker4.store.getThread("foreign-parent"));
    await broker4.shutdown();

    // --- peer mode: evict an offline parent ---
    const client3 = makeFakeClient();
    const bus3 = makeFakeBus();
    // give the peer relationship a message to open a thread, via a one-shot poll
    let delivered = false;
    bus3.poll = async () => {
      if (delivered) return { messages: [], ack: async () => {} };
      delivered = true;
      return { messages: [{ id: "m1", from: "alpha", fromId: "parent-1", body: "hi", replyTo: null, wake: true, expectsReply: false }], ack: async () => {} };
    };
    const broker3 = new CodexBroker({ bus: bus3, cwd: `${dir}/peer`, dataDir: `${dir}/peer`, logger: silent, connect: async () => client3, mode: "peer", pollIntervalMs: 999999, beatIntervalMs: 999999, sweepIntervalMs: 999999 });
    await broker3.start();
    await broker3.pollOnce(); // opens a thread for parent-1
    check("peer mode opened a thread for the parent", broker3.relationship.peerCount === 1);
    check("peer row persisted", !!broker3.store.getThread("parent-1"));

    // mark the parent dead + sweep -> evicted, row + slot freed
    bus3.dead.add("parent-1");
    await broker3.sweepOnce();
    check("offline parent evicted (peerCount 0)", broker3.relationship.peerCount === 0);
    check("evicted parent's row deleted", broker3.store.getThread("parent-1") === undefined);
    await broker3.shutdown();

    console.log(failures === 0 ? "\nBROKER-RESTART: PASS (fake connect + fake bus + temp sqlite)" : `\nFAIL: ${failures}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
