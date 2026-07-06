import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../routes/server";

// S2 Phase 3 — idle-reclaim HIBERNATES a resumable cloud session (a separate `hibernateLive`, NOT
// terminate) and a subsequent inbound REAWAKENS it via `claude --resume`. These are server-level
// tests: they drive the real handler through a fake claude and observe the persisted status/events +
// the reawakened child's argv (via the argv-echoing fake). Hibernate is default-ON; MA_HIBERNATE=0 is
// the byte-equivalent opt-out.

const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
const jsonOf = (r: Response) => r.json() as Promise<any>;
const FAKE = ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`];
const FAKE_ARGV = ["node", `${import.meta.dir}/fixtures/fake-claude-argv.mjs`];

async function mkAgentEnv(app: ReturnType<typeof buildServer>, envConfig: Record<string, unknown> = { type: "cloud" }) {
  const agent = await jsonOf(await app.fetch(new Request("http://x/v1/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })));
  const env = await jsonOf(await app.fetch(new Request("http://x/v1/environments", { method: "POST", headers: H, body: JSON.stringify({ config: envConfig }) })));
  return { agent, env };
}
async function mkSession(app: ReturnType<typeof buildServer>, body: Record<string, unknown>) {
  const { agent, env } = await mkAgentEnv(app);
  return await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id, ...body }) })));
}
const getSession = async (app: ReturnType<typeof buildServer>, id: string) => jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}`, { headers: H })));
const getEvents = async (app: ReturnType<typeof buildServer>, id: string) => (await jsonOf(await app.fetch(new Request(`http://x/v1/sessions/${id}/events`, { headers: H })))).data;
const rtOf = (s: any) => JSON.parse(s.metadata["ma:runtime"]);
async function pollAgentMessage(app: ReturnType<typeof buildServer>, id: string, min = 1): Promise<any[]> {
  const t0 = Date.now();
  for (;;) {
    const msgs = (await getEvents(app, id)).filter((e: any) => e.type === "agent.message");
    if (msgs.length >= min) return msgs;
    if (Date.now() - t0 > 3000) throw new Error("timeout waiting for agent.message");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// (1) idle → hibernate: NOT terminated. Persisted status stays "idle", ma:runtime.hibernated=true +
// hibernated_at, NO session.status_terminated event.
test("an idle resumable cloud session HIBERNATES (not terminates): status idle, hibernated flag set, no terminal", async () => {
  process.env.MA_IDLE_MS = "150";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib1", dataDir: mkdtempSync(join(tmpdir(), "hib1-")) });
    const session = await mkSession(app, {});
    expect(session.status).toBe("idle");
    await new Promise((r) => setTimeout(r, 400)); // idle past 150ms → hibernate

    const s = await getSession(app, session.id);
    expect(s.status).toBe("idle"); // hibernated, NOT terminated (wire status stays idle)
    const rt = rtOf(s);
    expect(rt.hibernated).toBe(true);
    expect(typeof rt.hibernated_at).toBe("string");
    const types = (await getEvents(app, session.id)).map((e: any) => e.type);
    expect(types).not.toContain("session.status_terminated");
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (2) reawaken on inbound: POST events to a hibernated session → no 404/409, event delivered (the fake
// worker echoes), ma:runtime.hibernated cleared (markAwake).
test("a POST to a hibernated session REAWAKENS it (no 404/409), delivers the event, clears the hibernate flag", async () => {
  process.env.MA_IDLE_MS = "150";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib2", dataDir: mkdtempSync(join(tmpdir(), "hib2-")) });
    const session = await mkSession(app, {});
    await new Promise((r) => setTimeout(r, 400)); // hibernate
    expect(rtOf(await getSession(app, session.id)).hibernated).toBe(true);

    const post = await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) }));
    expect(post.status).toBe(200); // reawakened — neither 404 (no live) nor 409 (terminated)

    const msgs = await pollAgentMessage(app, session.id);
    expect(msgs.some((e: any) => (e.content?.[0]?.text ?? "").includes("echo"))).toBe(true); // worker ran

    const rt = rtOf(await getSession(app, session.id));
    expect(rt.hibernated).toBeFalsy(); // markAwake cleared it
    expect(rt.claude_session_id).toBeTruthy(); // identity preserved
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (3) reawaken argv: the reawakened spawn carries --resume <claude_session_id>, NOT --session-id.
test("the reawakened child spawns with --resume <claude_session_id> (not --session-id)", async () => {
  process.env.MA_IDLE_MS = "150";
  try {
    const app = buildServer({ claudeArgv: FAKE_ARGV, salt: "hib3", dataDir: mkdtempSync(join(tmpdir(), "hib3-")) });
    const session = await mkSession(app, { claude_session_id: "RESUMEME" });
    await new Promise((r) => setTimeout(r, 400)); // hibernate

    await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "go" }] }] }) }));
    const [msg] = await pollAgentMessage(app, session.id);
    const facts = JSON.parse(msg.content[0].text) as { argv: string[] };
    const ri = facts.argv.indexOf("--resume");
    expect(ri).toBeGreaterThanOrEqual(0);
    expect(facts.argv[ri + 1]).toBe("RESUMEME");
    expect(facts.argv).not.toContain("--session-id"); // §0 mutual exclusion
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (4) SSE continuity: a stream attached BEFORE hibernation still receives a post-reawaken event (the
// subscribers Set is carried through the `hibernated` map and reused by the reawakened session).
test("an SSE stream attached before hibernation still receives events after reawaken (Set carried)", async () => {
  process.env.MA_IDLE_MS = "200";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib4", dataDir: mkdtempSync(join(tmpdir(), "hib4-")) });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    try {
      const base = `http://localhost:${server.port}`;
      const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
      const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
      const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

      const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
      const reader = sse.body!.getReader();
      const dec = new TextDecoder();
      const seen: string[] = [];
      let closed = false;
      const collect = (async () => {
        let buf = "";
        for (;;) {
          let done: boolean, value: Uint8Array | undefined;
          try { ({ done, value } = await reader.read()); } catch { closed = true; break; } // socket force-closed on server.stop
          if (done) { closed = true; break; }
          buf += dec.decode(value, { stream: true });
          for (const line of buf.split("\n")) if (line.startsWith("event: ")) seen.push(line.slice(7));
        }
      })();

      await new Promise((r) => setTimeout(r, 100)); // let the subscriber register
      await new Promise((r) => setTimeout(r, 400)); // idle past 200ms → hibernate (stream stays OPEN, no terminal)
      expect(closed).toBe(false); // hibernate does NOT drain subscribers

      await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] }) }); // reawaken

      // The carried stream must receive a post-reawaken event.
      const t0 = Date.now();
      while (!seen.includes("agent.message") && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
      expect(seen).toContain("agent.message");
      expect(seen).not.toContain("session.status_terminated"); // never a terminal during hibernate/reawaken
      void collect;
    } finally {
      server.stop(true);
    }
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (5) MA_HIBERNATE=0 opt-out: idle-reclaim TERMINATES (unchanged) and POST events → 409.
test("MA_HIBERNATE=0: an idle session terminates (unchanged), POST events → 409", async () => {
  process.env.MA_IDLE_MS = "150";
  process.env.MA_HIBERNATE = "0";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib5", dataDir: mkdtempSync(join(tmpdir(), "hib5-")) });
    const session = await mkSession(app, {});
    await new Promise((r) => setTimeout(r, 400));

    const s = await getSession(app, session.id);
    expect(s.status).toBe("terminated");
    const types = (await getEvents(app, session.id)).map((e: any) => e.type);
    expect(types).toContain("session.status_terminated");
    const post = await app.fetch(new Request(`http://x/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "hi" }] }) }));
    expect(post.status).toBe(409);
  } finally {
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_HIBERNATE;
  }
});

// (6) kind-gate: a codex session idle-reclaims to TERMINATED, never hibernated (no --resume path).
test("a codex session idle-reclaims to terminated, never hibernated (kind-gate)", async () => {
  process.env.MA_IDLE_MS = "150";
  try {
    // Minimal fake shared CodexConnection (mirrors codex-dispatch.test.ts).
    let n = 0;
    const threads: any[] = [];
    const connection: any = {
      threads, client: { exitPromise: new Promise<void>(() => {}) },
      async openThread() {
        const listeners = new Set<(e: any) => void>();
        const s: any = { threadId: `thr_${++n}`, onEvent(fn: any) { listeners.add(fn); return () => listeners.delete(fn); }, async inject() {}, async interrupt() {}, resolveGate() { return false; }, emit(e: any) { for (const fn of listeners) fn(e); } };
        threads.push(s); return s;
      },
      closeThread() {}, async close() {},
    };
    const app = buildServer({ claudeArgv: [], salt: "hib6", codexConnection: connection });
    const { agent, env } = await mkAgentEnv(app, { type: "codex" });
    const session = await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })));
    await new Promise((r) => setTimeout(r, 400));

    expect((await getSession(app, session.id)).status).toBe("terminated"); // codex terminates, never hibernates
    await app.shutdown();
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (7) maxSessions excludes hibernated: a hibernated session frees its live slot, so a new create
// succeeds even at a cap of 1.
test("a hibernated session does NOT count toward maxSessions (its live slot is freed)", async () => {
  process.env.MA_IDLE_MS = "150";
  process.env.MA_MAX_SESSIONS = "1";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib7", dataDir: mkdtempSync(join(tmpdir(), "hib7-")) });
    const a = await mkSession(app, {});
    expect(a.status).toBe("idle");
    await new Promise((r) => setTimeout(r, 400)); // A hibernates → live.size back to 0
    expect(rtOf(await getSession(app, a.id)).hibernated).toBe(true);

    // A new create must succeed (would 503 if the hibernated A still occupied the single slot).
    const { agent, env } = await mkAgentEnv(app);
    const res = await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) }));
    expect(res.status).toBe(200);
  } finally {
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_MAX_SESSIONS;
  }
});

// (8) hibernation-aware terminate: archiving a hibernated session emits session.status_terminated,
// drains the carried SSE Set (stream closes), and deletes the hibernated entry (subsequent POST → 409).
test("archiving a hibernated session emits the terminal, closes its carried SSE stream, and cleans up", async () => {
  process.env.MA_IDLE_MS = "200";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib8", dataDir: mkdtempSync(join(tmpdir(), "hib8-")) });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    try {
      const base = `http://localhost:${server.port}`;
      const agent = await (await fetch(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8" }) })).json();
      const env = await (await fetch(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })).json();
      const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })).json();

      const sse = await fetch(`${base}/v1/sessions/${session.id}/events/stream`, { headers: H });
      const reader = sse.body!.getReader();
      const dec = new TextDecoder();
      const seen: string[] = [];
      let closed = false;
      const collect = (async () => {
        let buf = "";
        for (;;) {
          let done: boolean, value: Uint8Array | undefined;
          try { ({ done, value } = await reader.read()); } catch { closed = true; break; } // socket force-closed on server.stop
          if (done) { closed = true; break; }
          buf += dec.decode(value, { stream: true });
          for (const line of buf.split("\n")) if (line.startsWith("event: ")) seen.push(line.slice(7));
        }
      })();

      await new Promise((r) => setTimeout(r, 100)); // register
      await new Promise((r) => setTimeout(r, 400)); // hibernate
      await fetch(`${base}/v1/sessions/${session.id}/archive`, { method: "POST", headers: H });

      await Promise.race([collect, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE stream did not close after archive of a hibernated session")), 5000))]);
      expect(seen).toContain("session.status_terminated");
      expect(closed).toBe(true);

      // The hibernated entry is gone → a POST no longer reawakens; the session is terminal (409).
      const post = await fetch(`${base}/v1/sessions/${session.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "hi" }] }) });
      expect(post.status).toBe(409);
    } finally {
      server.stop(true);
    }
  } finally {
    delete process.env.MA_IDLE_MS;
  }
});

// (9) reawaken re-checks maxSessions: at the live cap, a reawaken 503s honestly rather than over-forking.
test("reawaken re-checks maxSessions and 503s at the cap (honest, not over-forking)", async () => {
  process.env.MA_IDLE_MS = "150";
  process.env.MA_MAX_SESSIONS = "1";
  try {
    const app = buildServer({ claudeArgv: FAKE, salt: "hib9", dataDir: mkdtempSync(join(tmpdir(), "hib9-")) });
    const a = await mkSession(app, {});
    await new Promise((r) => setTimeout(r, 400)); // A hibernates → live.size 0
    expect(rtOf(await getSession(app, a.id)).hibernated).toBe(true);

    // Fill the single slot with a fresh live session B, then immediately reawaken A (B still live).
    const { agent, env } = await mkAgentEnv(app);
    const b = await jsonOf(await app.fetch(new Request("http://x/v1/sessions", { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })));
    expect(b.status).toBe("idle"); // B is live (occupies the slot)

    const post = await app.fetch(new Request(`http://x/v1/sessions/${a.id}/events`, { method: "POST", headers: H, body: JSON.stringify({ events: [{ type: "user.message", content: "hi" }] }) }));
    expect(post.status).toBe(503); // reawaken sees live.size (B) >= cap → 503, does not over-fork
  } finally {
    delete process.env.MA_IDLE_MS;
    delete process.env.MA_MAX_SESSIONS;
  }
});
