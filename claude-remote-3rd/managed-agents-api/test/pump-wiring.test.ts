import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";
import type { Store } from "../core/store";
import type { MaEvent } from "../core/types";

// ADV-1 + ADV-2 — pump watch/unwatch wiring in the two redis-mode consumers (SSE handler + awaitIdleText).
// Redis isn't available in this harness, so we inject a FAKE pump via the `makePump` DI seam and drive the
// redis-mode code paths (redisEnabled:true) without a real Redis. A redis-up run is the full end-to-end
// verification; these assert the wiring the fix adds.

const H = { "content-type": "application/json" };
const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];
type Subscriber = (e: MaEvent, seq: number) => void;

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => (resolve = r)); return { promise, resolve }; };
const poll = async (pred: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error("poll timeout"); await new Promise((r) => setTimeout(r, 5)); }
};

// ADV-1: awaitIdleText (redis mode) must pump.watch(sid) on attach + pump.unwatch(sid) on detach — else the
// pump seeds no cursor for the session and a non-terminal idle event (which sinkFor does NOT locally fan in
// redis mode) is never delivered → send_and_wait silently times out. The fake pump here DRAINS from the
// store (the redis Stream's stand-in), mirroring the real pump: with the fix's watch() seeding the cursor,
// the idle IS delivered and send_and_wait resolves; without it, the fake pump never watches the sid → timeout.
test("awaitIdleText wires pump.watch/unwatch (redis mode) so the pump delivers the idle — send_and_wait resolves (ADV-1)", async () => {
  let storeRef: Store | undefined;
  const watchCalls: string[] = [];
  const unwatchCalls: string[] = [];
  // A store-backed stand-in for the real redis pump: watch() seeds a cursor at the stream end and a poll
  // drains newer store events into the session's local subscribers (exactly what makeReplicaPump does off
  // the redis Stream). This is the delivery channel awaitIdleText depends on in redis mode.
  const makePump = (deps: { subscribersFor: (sid: string) => Set<Subscriber> | undefined }) => {
    const cursors = new Map<string, number>();
    let iv: ReturnType<typeof setInterval> | undefined;
    const drain = (sid: string) => {
      const subs = deps.subscribersFor(sid);
      if (!storeRef || !subs || subs.size === 0) return;
      for (const { seq, event } of storeRef.listEventsSince(sid, cursors.get(sid) ?? 0, 10000)) {
        for (const push of subs) push(event, seq);
        cursors.set(sid, seq);
      }
    };
    return {
      watch(sid: string) { watchCalls.push(sid); if (!cursors.has(sid)) cursors.set(sid, storeRef!.maxSeq(sid)); return Promise.resolve(cursors.get(sid)!); },
      unwatch(sid: string) { unwatchCalls.push(sid); cursors.delete(sid); },
      async start() { iv = setInterval(() => { for (const sid of [...cursors.keys()]) drain(sid); }, 8); (iv as { unref?: () => void }).unref?.(); },
      async stop() { if (iv) clearInterval(iv); },
    } as unknown as ReturnType<typeof import("../events/fanout").makeReplicaPump>;
  };
  const app = buildServer({ claudeArgv: FAKE, salt: "pw-adv1", redisEnabled: true, makePump });
  storeRef = app.store;
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  const client = new Client({ name: "driver", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  try {
    const spawn = JSON.parse((await client.callTool({ name: "spawn_peer", arguments: {} }) as any).content[0].text);
    const id = spawn.session_id as string;
    const n = `adv1-${Math.random().toString(36).slice(2, 8)}`;
    const r = JSON.parse((await client.callTool({ name: "send_and_wait", arguments: { session_id: id, text: n, timeout_ms: 8000 } }) as any).content[0].text);
    // Delivered via the pump path (not sinkFor's local fanout, which is redis-suppressed for non-terminals):
    expect(r.status).toBe("idle");
    expect(r.text).toBe(`echo:${n}`);
    // The wiring the fix adds: watch on attach + unwatch on detach, both for this session.
    expect(watchCalls).toContain(id);
    expect(unwatchCalls).toContain(id);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

// ADV-2: if the SSE client aborts DURING the awaited backfill (here: while pump.watch() is still pending),
// cleanup() runs with `unsub` still undefined, so the buffered `push` is never detached — subs.size stays
// >0, so pump.unwatch + relay-GC are skipped (a permanent leak). The post-await abort guard must detach +
// re-release: the subscriber Set drains to 0 and pump.unwatch fires.
test("SSE abort during backfill detaches the subscriber + fires pump.unwatch (ADV-2)", async () => {
  const gate = deferred(); // hold pump.watch() pending → the SSE backfill await parks here
  const unwatchCalls: string[] = [];
  let subscribersFor!: (sid: string) => Set<Subscriber> | undefined;
  const makePump = (deps: { subscribersFor: (sid: string) => Set<Subscriber> | undefined }) => {
    subscribersFor = deps.subscribersFor;
    return {
      watch(_sid: string) { return gate.promise.then(() => 0); }, // stays pending until the test releases it
      unwatch(sid: string) { unwatchCalls.push(sid); },
      async start() {},
      async stop() {},
    } as unknown as ReturnType<typeof import("../events/fanout").makeReplicaPump>;
  };
  const app = buildServer({ claudeArgv: FAKE, salt: "pw-adv2", redisEnabled: true, makePump });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const base = `http://localhost:${server.port}`;
  try {
    const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "m" }) })).json() as any;
    const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json() as any;
    const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json() as any;
    const sid = session.id as string;

    const ac = new AbortController();
    const sse = await fetch(`${base}/v1/sessions/${sid}/events/stream`, { signal: ac.signal });
    const reader = sse.body!.getReader();
    await reader.read(); // priming heartbeat → start() ran; push is attached, backfill now parked on pump.watch
    await poll(() => (subscribersFor(sid)?.size ?? 0) === 1); // subscriber attached
    expect(unwatchCalls).not.toContain(sid); // watch still pending, nothing released yet

    ac.abort(); // client goes away MID-backfill → cleanup() runs with unsub still undefined
    reader.cancel().catch(() => {});
    await poll(() => (subscribersFor(sid)?.size ?? 0) === 1, 200).catch(() => {}); // give the abort event a tick
    gate.resolve(); // let pump.watch() resolve → subscribeWithBackfill returns → the post-await guard runs

    // The fix: the subscriber Set drains to 0 and pump.unwatch fires for this session.
    await poll(() => (subscribersFor(sid)?.size ?? 0) === 0 && unwatchCalls.includes(sid));
    expect(subscribersFor(sid)?.size ?? 0).toBe(0);
    expect(unwatchCalls).toContain(sid);
  } finally {
    await app.shutdown();
    server.stop(true);
  }
}, 20000);
