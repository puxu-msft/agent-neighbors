import { test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../routes/server";

// S4 P3 Deliverable 3 — the ownership-checked drive tools (send / send_and_wait / respond / tail_events /
// interrupt) driven by an INDEPENDENT sdk MCP Client through the REAL buildServer /mcp co-mount, against
// the $0 fake-claude fixtures. The oracle is external: the fake emits `echo:${sentText}` as an ASSISTANT
// message, so a returned `echo:<nonce>` proves an assistant emission of THIS turn (not the caller's own
// echoed user.message). No sdk↔sdk self-consistency — every assertion checks the tool's real effect.

async function startBackend(salt: string, fixture = "fake-claude.mjs") {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/${fixture}`], salt });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  return { app, server, base: `http://localhost:${server.port}` };
}

async function connect(base: string, name: string) {
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  return { client, transport };
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return JSON.parse(res.content?.[0]?.text as string);
}

/** Raw text of a tool result (for the not_found rejections, which aren't JSON). */
async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as any;
  return res.content?.[0]?.text as string;
}

const nonce = (p: string) => `${p}-${Math.random().toString(36).slice(2, 10)}`;

test("send_and_wait nonce oracle: returns the assistant text `echo:<nonce>` of THIS turn (W2)", async () => {
  const { app, server, base } = await startBackend("p3-nonce");
  const { client } = await connect(base, "driver");
  try {
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const n = nonce("nonce"); // send the BARE nonce — the fake emits `echo:${sentText}`
    const r = await callJson(client, "send_and_wait", { session_id: id, text: n });
    expect(r.status).toBe("idle");
    expect(r.stop_reason).toBe("end_turn");
    // The assistant emission (echo: prefix) of THIS nonce — NOT the caller's own echoed user.message.
    expect(r.text).toBe(`echo:${n}`);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("race-hammer: rapid spawn_peer -> send_and_wait (no delay) still returns echo:<nonce>, never a [timeout] empty (F2 backfill)", async () => {
  const { app, server, base } = await startBackend("p3-race");
  const { client } = await connect(base, "driver");
  try {
    // Hammer several turns back to back — the turn may complete before the await attaches, exercising the
    // attach-first + backfill-from-cursor path (a naive post-hoc subscribe would silently time out here).
    for (let i = 0; i < 6; i++) {
      const out = await callJson(client, "spawn_peer");
      const n = nonce(`race${i}`);
      const r = await callJson(client, "send_and_wait", { session_id: out.session_id, text: n, timeout_ms: 10000 });
      expect(r.status).toBe("idle");
      expect(r.text).toBe(`echo:${n}`);
    }
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("requires_action + respond: send_and_wait surfaces the gate; respond{approve} lets the turn proceed to end_turn", async () => {
  // The fake-claude-tool fixture blocks on a permission control_request (regardless of permission_mode),
  // so a real requires_action gate is exercised end to end through spawn_peer + the drive tools.
  const { app, server, base } = await startBackend("p3-ra", "fake-claude-tool.mjs");
  const { client } = await connect(base, "driver");
  try {
    const out = await callJson(client, "spawn_peer", { permission_mode: "default" }); // opt into gating intent
    const id = out.session_id as string;

    // USE_TOOL → the fake declares a tool + asks permission → send_and_wait must surface requires_action
    // (NOT a silent partial), naming the pending agent.tool_use event id + pointing at respond.
    const gated = await callJson(client, "send_and_wait", { session_id: id, text: "please USE_TOOL", timeout_ms: 10000 });
    expect(gated.status).toBe("requires_action");
    expect(Array.isArray(gated.event_ids)).toBe(true);
    expect(gated.event_ids.length).toBeGreaterThanOrEqual(1);
    expect(typeof gated.hint).toBe("string"); // points at respond

    const eventId = gated.event_ids[0] as string;
    const ack = await callJson(client, "respond", { session_id: id, event_id: eventId, decision: "approve" });
    expect(ack.status).toBe("responded");
    expect(ack.decision).toBe("approve");

    // The turn proceeds: the fake emits the tool_result then result{end_turn}. Drain by cursor and assert
    // a subsequent end_turn idle + the tool_result referencing the confirmed tool.
    let sawEndTurn = false;
    let sawToolResult = false;
    const t0 = Date.now();
    let after = -1;
    while (Date.now() - t0 < 8000 && !(sawEndTurn && sawToolResult)) {
      const tail = await callJson(client, "tail_events", { session_id: id, after_seq: after });
      for (const { event } of tail.events) {
        if (event.type === "session.status_idle" && event.stop_reason?.type === "end_turn") sawEndTurn = true;
        if (event.type === "agent.tool_result" && event.tool_use_id === eventId) sawToolResult = true;
      }
      after = tail.last_seq;
      if (!(sawEndTurn && sawToolResult)) await new Promise((r) => setTimeout(r, 25));
    }
    expect(sawToolResult).toBe(true);
    expect(sawEndTurn).toBe(true);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("tail_events drains an owned session's log by seq cursor (last_seq advances, no re-delivery)", async () => {
  const { app, server, base } = await startBackend("p3-tail");
  const { client } = await connect(base, "driver");
  try {
    const out = await callJson(client, "spawn_peer");
    const id = out.session_id as string;
    const n = nonce("tail");
    await callJson(client, "send_and_wait", { session_id: id, text: n });

    // Full drain from the start.
    const first = await callJson(client, "tail_events", { session_id: id });
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.some((x: any) => x.event.type === "agent.message" && x.event.content?.[0]?.text === `echo:${n}`)).toBe(true);
    // seqs are monotonic and last_seq is the final one.
    const seqs = first.events.map((x: any) => x.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(first.last_seq).toBe(seqs[seqs.length - 1]);
    // Cursored re-poll from last_seq returns nothing new (no re-delivery) until the next turn.
    const empty = await callJson(client, "tail_events", { session_id: id, after_seq: first.last_seq });
    expect(empty.events.length).toBe(0);
    expect(empty.last_seq).toBe(first.last_seq);
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);

test("interrupt stops an in-flight turn: it emits a status_idle{end_turn} without completing the gated tool", async () => {
  // Start a turn that BLOCKS on a permission gate (fake-claude-tool), then interrupt it. The interrupt
  // path SIGINTs the worker and emits status_idle{end_turn} — the turn ends without the tool_result.
  // (The fake then dies on SIGINT, so the session reaches terminal + ownership is released; the drive
  // tools would then return not_found. We therefore read the DURABLE log via the /v1 GET endpoint, which
  // reflects the event history regardless of ownership/terminal — the interrupt's end_turn is emitted
  // synchronously before the async child-death terminal, so it's durably recorded.)
  const { app, server, base } = await startBackend("p3-int", "fake-claude-tool.mjs");
  const { client } = await connect(base, "driver");
  const histEvents = async (id: string) => (await (await app.fetch(new Request(`${base}/v1/sessions/${id}/events`))).json()).data as any[];
  try {
    const out = await callJson(client, "spawn_peer", { permission_mode: "default" });
    const id = out.session_id as string;

    // Fire-and-forget a blocking turn (send, not send_and_wait) so we can interrupt it mid-flight.
    const sent = await callJson(client, "send", { session_id: id, text: "please USE_TOOL" });
    expect(sent.status).toBe("sent");

    const waitFor = async (pred: (evs: any[]) => boolean, ms = 8000) => {
      const t0 = Date.now();
      let seen: any[] = [];
      while (Date.now() - t0 < ms) {
        seen = await histEvents(id);
        if (pred(seen)) return seen;
        await new Promise((r) => setTimeout(r, 20));
      }
      return seen;
    };

    // The gate appears (turn in flight, blocked on the control_response), tool NOT completed.
    const beforeInt = await waitFor((evs) => evs.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action"));
    expect(beforeInt.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action")).toBe(true);
    expect(beforeInt.some((e) => e.type === "agent.tool_result")).toBe(false);

    const ir = await callJson(client, "interrupt", { session_id: id });
    expect(ir.status).toBe("interrupted");

    // The interrupt emits a status_idle{end_turn} AFTER the gate (the turn ended); the tool_result never arrives.
    const afterInt = await waitFor((evs) => evs.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn"));
    expect(afterInt.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")).toBe(true);
    expect(afterInt.some((e) => e.type === "agent.tool_result")).toBe(false); // interrupt stopped it before the tool ran
  } finally {
    await client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 20000);

test("cross-connection drive is rejected with not_found (F7); list_sessions shows only own", async () => {
  const { app, server, base } = await startBackend("p3-own");
  const a = await connect(base, "owner-a");
  const b = await connect(base, "intruder-b");
  try {
    const outA = await callJson(a.client, "spawn_peer");
    const idA = outA.session_id as string;

    // Client B (which did NOT spawn idA) is rejected on every drive/poll tool with a uniform not_found
    // (no existence leak — same result an absent session would get).
    expect(await callText(b.client, "send", { session_id: idA, text: "x" })).toContain("not_found");
    expect(await callText(b.client, "send_and_wait", { session_id: idA, text: "x" })).toContain("not_found");
    expect(await callText(b.client, "interrupt", { session_id: idA })).toContain("not_found");
    expect(await callText(b.client, "tail_events", { session_id: idA })).toContain("not_found");
    expect(await callText(b.client, "respond", { session_id: idA, event_id: "sevt_x", decision: "approve" })).toContain("not_found");

    // list_sessions is scoped: A sees its own peer; B sees none of A's.
    const listA = await callJson(a.client, "list_sessions");
    expect(listA.data.map((s: any) => s.id)).toContain(idA);
    const listB = await callJson(b.client, "list_sessions");
    expect(listB.data.map((s: any) => s.id)).not.toContain(idA);

    // But A itself CAN drive its own peer (the guard is scoped to the owner, not a blanket block).
    const okOwn = await callJson(a.client, "send_and_wait", { session_id: idA, text: "hello" });
    expect(okOwn.status).toBe("idle");
    expect(okOwn.text).toBe("echo:hello");
  } finally {
    await a.client.close();
    await b.client.close();
    await app.shutdown();
    server.stop(true);
  }
}, 15000);
