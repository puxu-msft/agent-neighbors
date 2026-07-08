import { test, expect } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { buildServer } from "../routes/server";

// Drives the local backend with the REAL official SDK (@anthropic-ai/sdk) pointed at it via baseURL. The SDK is the fidelity oracle: if its beta.{agents,environments,sessions}.* calls and its SSE stream decoder accept our responses, the wire shapes are compatible. Backed by the deterministic fake-claude stub, so no cost / no real claude needed.
test("official SDK drives a full turn against the local backend", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "sdk" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: "sk-test", baseURL: `http://localhost:${server.port}` });

  try {
    const agent = await client.beta.agents.create({ name: "t", model: "claude-opus-4-8" } as any);
    expect(agent.id).toMatch(/^agent_/);
    // model must be a faithful object (not the bare string the client sent), version a number.
    expect(agent.model).toEqual({ id: "claude-opus-4-8", speed: "standard" });
    expect(typeof agent.version).toBe("number");

    const env = await client.beta.environments.create({
      name: "e",
      config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} },
    } as any);
    expect(env.id).toMatch(/^env_/);

    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);
    expect(session.id).toMatch(/^session_/);
    expect(session.status).toBe("idle");
    // Session carries the new faithful fields, and agent is a resolved snapshot (model object).
    expect(session.title).toBeNull();
    expect(Array.isArray(session.vault_ids)).toBe(true);
    expect(session.stats).toBeDefined();
    expect((session.agent as any).model.id).toBe("claude-opus-4-8");

    // stream-first: open the SSE stream before sending (no replay)
    const stream = await client.beta.sessions.events.stream(session.id);
    const collector = (async () => {
      const seen: string[] = [];
      let idleEv: any = null;
      for await (const ev of stream) {
        seen.push((ev as any).type);
        if ((ev as any).type === "session.status_idle") {
          idleEv = ev;
          break;
        }
      }
      return { seen, idleEv };
    })();

    const sendResult = await client.beta.sessions.events.send(session.id, {
      events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
    } as any);
    // events.send returns { data: [...] } per the SDK, not { ok: true }.
    expect(Array.isArray(sendResult.data)).toBe(true);

    const { seen, idleEv } = await Promise.race([
      collector,
      new Promise<{ seen: string[]; idleEv: any }>((_, rej) => setTimeout(() => rej(new Error("SDK stream timeout")), 8000)),
    ]);

    expect(seen).toContain("session.status_running");
    expect(seen).toContain("agent.message");
    expect(seen).toContain("session.status_idle");
    // stop_reason is just { type: "end_turn" } — no event_ids (that belongs to requires_action).
    expect((idleEv as any).stop_reason).toEqual({ type: "end_turn" });
  } finally {
    server.stop(true);
  }
}, 15000);

// Fidelity oracle for the genuine `session.error` event (W1): a real backend error must deserialize
// through the official SDK's SSE decoder as BetaManagedAgentsSessionErrorEvent — i.e. carry the
// `error:{ type:"unknown_error", message, retry_status:{type} }` wrapper, NOT a bare `.message`.
// Driven by the fake-claude-error stub (emits an error result line → session.error + terminated).
test("official SDK deserializes a genuine session.error with the error{} wrapper (unknown_error + retry_status)", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude-error.mjs`], salt: "sdkerr" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: "sk-test", baseURL: `http://localhost:${server.port}` });

  try {
    const agent = await client.beta.agents.create({ name: "t", model: "claude-opus-4-8" } as any);
    const env = await client.beta.environments.create({ name: "e", config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} } } as any);
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);

    // stream-first (no replay), then send a turn the fake answers with an error result.
    const stream = await client.beta.sessions.events.stream(session.id);
    const collector = (async () => {
      let errEv: any = null;
      for await (const ev of stream) {
        if ((ev as any).type === "session.error") { errEv = ev; break; }
      }
      return errEv;
    })();

    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] } as any);

    const errEv = await Promise.race([
      collector,
      new Promise<any>((_, rej) => setTimeout(() => rej(new Error("SDK session.error timeout")), 8000)),
    ]);

    // The SDK yields the typed BetaManagedAgentsSessionErrorEvent — assert the SDK-faithful wrapper.
    expect(errEv).toBeTruthy();
    expect(errEv.type).toBe("session.error");
    expect(errEv.error).toBeDefined();
    expect(errEv.error.type).toBe("unknown_error");
    expect(typeof errEv.error.message).toBe("string");
    expect(errEv.error.message.length).toBeGreaterThan(0);
    expect(["terminal", "exhausted", "retrying"]).toContain(errEv.error.retry_status.type);
    expect(errEv.error.retry_status.type).toBe("terminal"); // a hard backend failure defaults to terminal
    // No stray bare `.message` on the event (the pre-W1 shape) — it lives under `.error.message` now.
    expect((errEv as any).message).toBeUndefined();
  } finally {
    server.stop(true);
  }
}, 15000);

// Type/shape oracle for the permission gate: the official SDK's SSE decoder must accept our
// requires_action stop_reason and agent.tool_use shape, and accept a user.tool_confirmation send.
test("official SDK drives a requires_action permission turn end-to-end", async () => {
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude-tool.mjs`], salt: "sdkra" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: "sk-test", baseURL: `http://localhost:${server.port}` });

  try {
    const agent = await client.beta.agents.create({ name: "t", model: "claude-opus-4-8" } as any);
    const env = await client.beta.environments.create({ name: "e", config: { type: "cloud", networking: { type: "unrestricted" }, packages: {} } } as any);
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id } as any);

    const stream = await client.beta.sessions.events.stream(session.id);
    const seen: string[] = [];
    let toolUseId: string | undefined;
    let confirmed = false;
    let endTurn = false;
    const run = (async () => {
      for await (const ev of stream) {
        const e = ev as any;
        seen.push(e.type);
        if (e.type === "agent.tool_use") toolUseId = e.id;
        if (e.type === "session.status_idle" && e.stop_reason?.type === "requires_action" && !confirmed) {
          confirmed = true;
          await client.beta.sessions.events.send(session.id, { events: [{ type: "user.tool_confirmation", result: "allow", tool_use_id: toolUseId }] } as any);
        }
        if (e.type === "session.status_idle" && e.stop_reason?.type === "end_turn") { endTurn = true; break; }
      }
    })();

    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "USE_TOOL" }] }] } as any);
    await Promise.race([run, new Promise((_, rej) => setTimeout(() => rej(new Error("SDK requires_action timeout")), 10000))]);

    expect(seen).toContain("agent.tool_use");
    expect(confirmed).toBe(true);
    expect(endTurn).toBe(true);
  } finally {
    server.stop(true);
  }
}, 15000);

// Role-4 tolerance oracle: the ma-specific `session.notice` (NOT in the SDK event union) must NOT break
// the official SDK's event decoder. An inherit-mode skills-declaring agent emits a `session.notice`
// (notice="skill", reason="skills-not-materialized") at spawn; reading the archived log through the real
// SDK `beta.sessions.events.list(...)` must deserialize it without throwing and surface it verbatim.
test("official SDK tolerates the ma-specific session.notice in the event log (Role-4 unknown-event)", async () => {
  const H = { "content-type": "application/json", "x-api-key": "sk-test", "anthropic-beta": "managed-agents-2026-04-01" };
  const app = buildServer({ claudeArgv: ["node", `${import.meta.dir}/fixtures/fake-claude.mjs`], salt: "sdknotice" });
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const client = new Anthropic({ apiKey: "sk-test", baseURL: `http://localhost:${server.port}` });
  const jsonOf = (r: Response) => r.json() as Promise<any>;
  const base = `http://localhost:${server.port}`;
  try {
    // inherit mode (default, no MA_WORKER_CONFIG_MODE) → a skills-declaring agent emits the not-materialized
    // session.notice at spawn. Create via direct fetch (the SDK agent-create doesn't carry `skills`).
    const agent = await jsonOf(await app.fetch(new Request(`${base}/v1/agents`, { method: "POST", headers: H, body: JSON.stringify({ name: "t", model: "claude-opus-4-8", skills: [{ type: "anthropic", skill_id: "x" }] }) })));
    const env = await jsonOf(await app.fetch(new Request(`${base}/v1/environments`, { method: "POST", headers: H, body: JSON.stringify({ config: { type: "cloud" } }) })));
    const session = await jsonOf(await app.fetch(new Request(`${base}/v1/sessions`, { method: "POST", headers: H, body: JSON.stringify({ agent: agent.id, environment_id: env.id }) })));
    expect(session.status).toBe("idle");

    // Read the archived event log through the REAL SDK decoder — must not throw on the unknown type.
    const seen: string[] = [];
    let noticeEv: any = null;
    for await (const ev of client.beta.sessions.events.list(session.id)) {
      const e = ev as any;
      seen.push(e.type);
      if (e.type === "session.notice") noticeEv = e;
    }
    expect(noticeEv).toBeTruthy();          // the SDK yielded it (didn't drop/throw on the unknown type)
    expect(noticeEv.notice).toBe("skill");  // ma-specific fields survive the decoder verbatim
    expect(typeof noticeEv.reason).toBe("string");
  } finally {
    server.stop(true);
  }
}, 15000);
