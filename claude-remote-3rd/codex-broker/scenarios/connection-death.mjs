/**
 * connection-death — no-billing scenario for #2 live connection-death handling.
 *
 * The shared codex app-server can die mid-run, taking every thread with it.
 * Nothing else notices (boot-resume only helps on RESTART), so the daemon would
 * keep beat()-ing (false liveness) and poll()-ing (accepting unserviceable
 * messages). This verifies both reactions (fake connect + fake bus + temp sqlite):
 *
 *   clean-exit (default):
 *     - on the client's exitPromise resolving, beat/poll stop (no calls after death)
 *     - the connection is closed, onFatal fires with the exit error
 *     - the thread ROW survives (a restart would resume it)
 *   reconnect (opt-in):
 *     - a fresh connection is built via the injectable factory (2nd fake client)
 *     - the persisted thread is thread/resume'd on the new client
 *     - the subagent parent binding is preserved (boundParent), beat/poll resume
 *
 * Run: bun scenarios/connection-death.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexBroker } from "../src/broker.mjs";
import { METHOD } from "../src/codex/protocol.mjs";

let failures = 0;
function check(label, cond) {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Fake client with a CONTROLLABLE exitPromise (the death signal #2 subscribes
 * to). `die(err)` resolves it with an exitError, as transport.handleExit does. */
function makeFakeClient(startAt = 0) {
  let n = startAt;
  let resolveExit;
  const client = {
    sent: [],
    pid: 1234,
    exitError: null,
    exitPromise: new Promise((r) => { resolveExit = r; }),
    notificationHandler: null,
    serverRequestHandler: null,
    setNotificationHandler(fn) { this.notificationHandler = fn; },
    setServerRequestHandler(fn) { this.serverRequestHandler = fn; },
    async request(method, params) {
      this.sent.push({ method, params });
      if (method === METHOD.THREAD_START) return { thread: { id: `thr_${++n}`, sessionId: `s${n}`, path: `/r/${n}.jsonl` } };
      if (method === METHOD.THREAD_RESUME) return { thread: { id: params.threadId } };
      return {};
    },
    die(err) { this.exitError = err ?? new Error("app-server exited"); resolveExit(); },
    async close() {},
  };
  return client;
}

function makeFakeBus() {
  const calls = { beat: 0, poll: 0 };
  return {
    calls,
    sid: `codex-${Math.random().toString(36).slice(2)}`,
    alias: "codex",
    registered: false,
    dead: new Set(),
    setSid(sid) { if (!this.registered && sid) this.sid = sid; },
    async register() { this.registered = true; return { peerId: this.sid, alias: this.alias }; },
    async beat() { calls.beat++; },
    async send() { return { ref: "r", id: "r" }; },
    async poll() { calls.poll++; return { messages: [], ack: async () => {} }; },
    async isPeerAlive(peerId) { return !this.dead.has(peerId); },
    listPeers() { return []; },
    close() {},
  };
}

async function cleanExitCase(dir) {
  const client = makeFakeClient();
  const bus = makeFakeBus();
  let fatalErr = "unset";
  const broker = new CodexBroker({
    bus, cwd: dir, dataDir: `${dir}/clean`, logger: silent,
    connect: async () => client,
    // fast loops so we can observe they STOP after death
    beatIntervalMs: 10, pollIntervalMs: 10,
    onFatal: (e) => { fatalErr = e; },
  });
  await broker.start();
  const firstThread = broker.relationship.session.threadId;
  check("clean-exit: booted a thread", !!firstThread);

  await new Promise((r) => setTimeout(r, 40)); // let a few beat/poll cycles run
  const beatsBefore = bus.calls.beat;
  check("clean-exit: beating before death", beatsBefore > 0);

  const boom = new Error("app-server crashed");
  client.die(boom);
  await new Promise((r) => setTimeout(r, 60)); // death handler runs + loops would-be-fire

  const beatsAfter = bus.calls.beat;
  await new Promise((r) => setTimeout(r, 40));
  check("clean-exit: beat STOPPED after death", bus.calls.beat === beatsAfter);
  check("clean-exit: onFatal fired with the exit error", fatalErr === boom);
  check("clean-exit: thread row survived (restart would resume)", !!broker.store.getThread(broker.peerId));
}

async function reconnectCase(dir) {
  let call = 0;
  const client1 = makeFakeClient();     // boot client
  const client2 = makeFakeClient(10);   // reconnect client (different thread ids)
  const bus = makeFakeBus();
  let fatalErr = "unset";
  const broker = new CodexBroker({
    bus, cwd: dir, dataDir: `${dir}/reconn`, logger: silent,
    reconnect: true,
    connect: async () => (++call === 1 ? client1 : client2),
    beatIntervalMs: 10, pollIntervalMs: 10,
    onFatal: (e) => { fatalErr = e; },
  });
  await broker.start();

  // bind a parent so the subagent has a binding to preserve across reconnect
  await broker.relationship.handleInbound([{ id: "m1", from: "alice", fromId: "sid-alice", body: "hi", replyTo: null, wake: true, expectsReply: false }]);
  const firstThread = broker.relationship.session.threadId;
  check("reconnect: bound parent before death", broker.relationship.boundParent === "alice");

  client1.die(new Error("crash"));
  await new Promise((r) => setTimeout(r, 80)); // reconnect runs

  const resumed = client2.sent.some((s) => s.method === METHOD.THREAD_RESUME && s.params.threadId === firstThread);
  check("reconnect: resumed the persisted thread on the fresh client", resumed);
  check("reconnect: subagent parent binding preserved", broker.relationship.boundParent === "alice");
  check("reconnect: re-named the resumed thread with the parent alias", client2.sent.some((s) => s.method === METHOD.THREAD_NAME_SET && s.params.name === "alice"));
  check("reconnect: not fatal (stayed up)", fatalErr === "unset");

  // M3: a post-reconnect inbound must NOT re-fire setName (one-shot preserved).
  const namesBefore = client2.sent.filter((s) => s.method === METHOD.THREAD_NAME_SET).length;
  await broker.relationship.handleInbound([{ id: "m2", from: "alice", fromId: "sid-alice", body: "more", replyTo: null, wake: true, expectsReply: false }]);
  await new Promise((r) => setTimeout(r, 5));
  const namesAfter = client2.sent.filter((s) => s.method === METHOD.THREAD_NAME_SET).length;
  check("reconnect: no redundant setName on the next inbound (one-shot held)", namesAfter === namesBefore);

  const beatsA = bus.calls.beat;
  await new Promise((r) => setTimeout(r, 40));
  check("reconnect: beat resumed after reconnect", bus.calls.beat > beatsA);
  await broker.shutdown();
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "codex-broker-death-"));
  try {
    await cleanExitCase(dir);
    await reconnectCase(dir);
    console.log(failures === 0 ? "\nCONNECTION-DEATH: PASS (fake connect + fake bus + temp sqlite)" : `\nFAIL: ${failures}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
}

run().catch((err) => {
  console.error("scenario crashed:", err);
  process.exit(1);
});
